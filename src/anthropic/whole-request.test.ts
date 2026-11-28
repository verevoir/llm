import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@anthropic-ai/sdk', () => import('../test-support/anthropic-sdk.js'));

import Anthropic, {
  APIConnectionTimeoutError,
  anthropicCreate as mockCreate,
  anthropicStream as mockStream,
  messageOf,
  streamOf,
  unansweredCreate,
  withRequestId,
} from '../test-support/anthropic-sdk.js';
import { spanExporter } from '../test-support/spans.js';
import { chat, chatWithToolLoop, chatWithTools } from './index.js';
import { ATTR_VEREVOIR_PROVIDER_REQUEST_ID } from '../otel.js';
import { TIMEOUT_RETRIES } from '../retry-policy.js';
import { classifyLlmError, type ChatOptions, type ChatRetryInfo, type ToolDef } from '../index.js';

const BASE: ChatOptions = {
  systemPrompt: 's',
  turns: [{ role: 'user', content: 'q' }],
  apiKey: 'sk-test',
};

const textReply = (text: string) => messageOf([{ type: 'text', text }], 'end_turn');

const LOOKUP: ToolDef = {
  name: 'lookup',
  description: 'look something up',
  input_schema: { type: 'object', properties: {} },
};

/** The outcome of `call`: `'sent'`, or the message of what it rejected with. */
const outcomeOf = (call: Promise<unknown>) =>
  call.then(
    () => 'sent',
    (err: Error) => err.message
  );

beforeEach(() => {
  mockCreate.mockReset();
  mockStream.mockReset();
  spanExporter.reset();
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
    const options = { ...BASE, tools: [LOOKUP], model: 'pinned-model' };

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

  it('with no wholeRequestTimeoutMs, passes exactly the SDK default request timeout', async () => {
    mockCreate.mockResolvedValue(textReply('ok'));

    await chat({ ...BASE, stream: false });

    expect(mockCreate.mock.calls[0][1]).toEqual({ timeout: Anthropic.DEFAULT_TIMEOUT });
  });

  it('with wholeRequestTimeoutMs, passes exactly that timeout', async () => {
    mockCreate.mockResolvedValue(textReply('ok'));

    await chat({ ...BASE, stream: false, wholeRequestTimeoutMs: 1_234_567 });

    expect(mockCreate.mock.calls[0][1]).toEqual({ timeout: 1_234_567 });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '60000' as unknown as number])(
    'refuses a wholeRequestTimeoutMs of %s before sending a request',
    async (wholeRequestTimeoutMs) => {
      const outcome = await outcomeOf(chat({ ...BASE, stream: false, wholeRequestTimeoutMs }));

      expect({
        outcome,
        create: mockCreate.mock.calls.length,
        stream: mockStream.mock.calls.length,
      }).toEqual({
        outcome: expect.stringMatching(/^ChatOptions\.wholeRequestTimeoutMs must be a positive/),
        create: 0,
        stream: 0,
      });
    }
  );

  it('sends a whole request that never answers again at once, 1 + TIMEOUT_RETRIES times, then fails as a timeout', async () => {
    mockCreate.mockRejectedValue(new APIConnectionTimeoutError());
    const onRetry = vi.fn(async (_info: ChatRetryInfo) => {});

    const error = await chat({ ...BASE, stream: false, onRetry }).catch((err: unknown) => err);

    expect({
      create: mockCreate.mock.calls.length,
      delays: onRetry.mock.calls.map(([info]) => info.delayMs),
      kind: classifyLlmError(error).kind,
    }).toEqual({
      create: 1 + TIMEOUT_RETRIES,
      delays: Array(TIMEOUT_RETRIES).fill(0),
      kind: 'timeout',
    });
  });

  it("ends a whole request in flight on abort, with the caller's reason and no retry", async () => {
    mockCreate.mockImplementation(unansweredCreate);
    const controller = new AbortController();
    const reason = new Error('caller stopped');
    const onRetry = vi.fn(async () => {});

    const pending = chat({ ...BASE, stream: false, abortSignal: controller.signal, onRetry });
    await vi.waitFor(() => expect(mockCreate).toHaveBeenCalled());
    controller.abort(reason);
    const error = await pending.catch((err: unknown) => err);

    expect({
      error,
      create: mockCreate.mock.calls.length,
      retries: onRetry.mock.calls.length,
    }).toEqual({ error: reason, create: 1, retries: 0 });
  });

  it("reports a whole reply's request-id header as providerRequestId, on the usage and the span", async () => {
    mockCreate.mockResolvedValue(withRequestId({ ...textReply('ok'), id: 'msg_1' }, 'req_1'));

    const reply = await chat({ ...BASE, stream: false });

    expect({
      usage: reply.usage.providerRequestId,
      span: spanExporter.getFinishedSpans()[0].attributes[ATTR_VEREVOIR_PROVIDER_REQUEST_ID],
    }).toEqual({ usage: 'req_1', span: 'req_1' });
  });

  it('records the same span for a whole reply as for the same reply streamed, attribute for attribute', async () => {
    const message = messageOf(
      [{ type: 'text', text: 'ok' }],
      'end_turn',
      {
        input_tokens: 11,
        output_tokens: 7,
        cache_creation_input_tokens: 30,
        cache_read_input_tokens: 5,
        cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
      },
      { id: 'msg_1', model: 'answered-model' }
    );
    mockCreate.mockResolvedValue(withRequestId(message, 'req_1'));
    mockStream.mockReturnValue(streamOf(message, 'req_1'));

    await chat({ ...BASE, stream: false });
    await chat(BASE);

    const [whole, streamed] = spanExporter
      .getFinishedSpans()
      .map((span) => ({ name: span.name, status: span.status, attributes: span.attributes }));
    expect(whole).toEqual(streamed);
  });

  it('with stream: false, makes every call of chatWithToolLoop whole, its final call after maxIterations included', async () => {
    const toolCall = (id: string) =>
      messageOf([{ type: 'tool_use', id, name: 'lookup', input: {} }], 'tool_use');
    mockCreate
      .mockResolvedValueOnce(toolCall('tu_1'))
      .mockResolvedValueOnce(toolCall('tu_2'))
      .mockResolvedValueOnce(textReply('final'));

    const result = await chatWithToolLoop({
      ...BASE,
      stream: false,
      tools: [LOOKUP],
      maxIterations: 2,
      executor: async () => 'found',
    });

    expect({
      text: result.text,
      create: mockCreate.mock.calls.length,
      stream: mockStream.mock.calls.length,
      finalCallTools: (mockCreate.mock.calls[2][0] as { tools?: unknown[] }).tools ?? [],
    }).toEqual({ text: 'final', create: 3, stream: 0, finalCallTools: [] });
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
