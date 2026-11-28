import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@anthropic-ai/sdk', () => import('../test-support/anthropic-sdk.js'));

import {
  anthropicCreate as mockCreate,
  anthropicStream as mockStream,
  messageOf,
  streamOf,
} from '../test-support/anthropic-sdk.js';
import { chat, chatWithTools } from './index.js';
import { wholeRequestTimeoutMs } from './adapter.js';
import type { ChatOptions, ToolDef } from '../index.js';

const BASE: ChatOptions = {
  systemPrompt: 's',
  turns: [{ role: 'user', content: 'q' }],
  apiKey: 'sk-test',
};

const textReply = (text: string) => messageOf([{ type: 'text', text }], 'end_turn');

beforeEach(() => {
  mockCreate.mockReset();
  mockStream.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a request sent whole (ChatOptions.stream)', () => {
  it('with stream: false, calls messages.create once and messages.stream never', async () => {
    mockCreate.mockResolvedValue(textReply('whole'));

    const reply = await chat({ ...BASE, stream: false });

    expect({
      content: reply.content,
      create: mockCreate.mock.calls.length,
      stream: mockStream.mock.calls.length,
    }).toEqual({ content: 'whole', create: 1, stream: 0 });
  });

  it('with no stream option, calls messages.stream once and messages.create never', async () => {
    mockStream.mockReturnValue(streamOf(textReply('streamed')));

    const reply = await chat(BASE);

    expect({
      content: reply.content,
      create: mockCreate.mock.calls.length,
      stream: mockStream.mock.calls.length,
    }).toEqual({ content: 'streamed', create: 0, stream: 1 });
  });

  it('gives the same text, tool uses, stop reason, stop kind and usage, whole or streamed', async () => {
    const tool: ToolDef = {
      name: 'lookup',
      description: 'look something up',
      input_schema: { type: 'object', properties: {} },
    };
    const message = messageOf(
      [
        { type: 'text', text: 'checking' },
        { type: 'tool_use', id: 'tu_1', name: 'lookup', input: { q: 'x' } },
      ],
      'tool_use',
      {
        input_tokens: 11,
        output_tokens: 7,
        cache_creation_input_tokens: 30,
        cache_read_input_tokens: 5,
        cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
      },
      { id: 'msg_1', model: 'answered-model' }
    );
    mockCreate.mockResolvedValue(message);
    mockStream.mockReturnValue(streamOf(message));
    const options = { ...BASE, tools: [tool], model: 'pinned-model' };

    const whole = await chatWithTools({ ...options, stream: false });
    const streamed = await chatWithTools(options);

    const expected = {
      text: 'checking',
      toolUses: [{ id: 'tu_1', name: 'lookup', input: { q: 'x' } }],
      stopReason: 'tool_use',
      stopKind: 'tool_use',
      usage: {
        provider: 'anthropic',
        model: 'pinned-model',
        direction: 'reasoning',
        route: 'api-key',
        inputTokens: 11,
        outputTokens: 7,
        cacheCreationInputTokens: 30,
        cacheReadInputTokens: 5,
        cacheCreationEphemeral5mInputTokens: 10,
        cacheCreationEphemeral1hInputTokens: 20,
        providerRequestId: undefined,
      },
    };
    expect({ whole, streamed }).toEqual({ whole: expected, streamed: expected });
  });

  it("with maxTokens: 64000, passes a timeout of at least the SDK's expected time for it", async () => {
    mockCreate.mockResolvedValue(textReply('ok'));
    // The SDK's `calculateNonstreamingTimeout`: `(maxTime * maxTokens) / 128000`,
    // `maxTime` being 60 minutes in milliseconds.
    const expectedTime = (60 * 60 * 1000 * 64000) / 128000;

    await chat({ ...BASE, stream: false, maxTokens: 64000 });

    const [request, requestOptions] = mockCreate.mock.calls[0] as [
      { max_tokens: number },
      { timeout?: number } | undefined,
    ];
    expect({
      maxTokens: request.max_tokens,
      timeoutCoversExpected: (requestOptions?.timeout ?? 0) >= expectedTime,
    }).toEqual({ maxTokens: 64000, timeoutCoversExpected: true });
  });

  // The floor and the figure above it, on the function the routes share. The
  // SDK's default is ten minutes; its expected time reaches that at 21,334 tokens.
  it.each([
    ['an output limit whose expected time is under the default takes the default', 1024, 600_000],
    ['an output limit of 64000 takes its expected time, half an hour', 64000, 1_800_000],
    ['an output limit of 128000 takes its expected time, an hour', 128000, 3_600_000],
  ])('%s', (_, maxTokens, timeoutMs) => {
    expect(wholeRequestTimeoutMs(maxTokens, 600_000)).toBe(timeoutMs);
  });

  it("retries a 429 from messages.create on the policy's first wait, as a stream's is", async () => {
    vi.useFakeTimers();
    const rateLimited = Object.assign(new Error('provider said no'), { status: 429 });
    mockCreate.mockRejectedValueOnce(rateLimited).mockResolvedValueOnce(textReply('after retry'));
    const onRetry = vi.fn(async () => {});

    const pending = chat({ ...BASE, stream: false, onRetry });
    await vi.advanceTimersByTimeAsync(5_000);
    const reply = await pending;

    expect({
      content: reply.content,
      create: mockCreate.mock.calls.length,
      retries: onRetry.mock.calls,
    }).toEqual({
      content: 'after retry',
      create: 2,
      retries: [
        [{ attempt: 1, maxAttempts: 3, delayMs: 5_000, reason: 'Anthropic rate-limited (429)' }],
      ],
    });
  });

  it('calls onProgress once the reply has arrived, for each report_progress call it holds', async () => {
    mockCreate.mockResolvedValue(
      messageOf(
        [
          {
            type: 'tool_use',
            id: 'p1',
            name: 'report_progress',
            input: { percent: 20, message: 'a' },
          },
          {
            type: 'tool_use',
            id: 'p2',
            name: 'report_progress',
            input: { percent: 60, message: 'b' },
          },
          { type: 'text', text: 'done' },
        ],
        'end_turn'
      )
    );
    const onProgress = vi.fn(async () => {});

    await chat({ ...BASE, stream: false, onProgress });

    expect(onProgress.mock.calls).toEqual([
      [{ percent: 20, message: 'a' }],
      [{ percent: 60, message: 'b' }],
    ]);
  });
});
