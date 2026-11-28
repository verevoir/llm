import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@anthropic-ai/sdk', () => import('../test-support/anthropic-sdk.js'));

import {
  anthropicStream as mockStream,
  anthropicCtor as mockClientCtor,
  messageStream,
  failingStream,
} from '../test-support/anthropic-sdk.js';
import { maxRetriesRows } from '../test-support/fetch-driver.js';
import { chat, chatWithTools } from './index.js';
import {
  classifyLlmError,
  EmptyResponseError,
  setModelSpanSink,
  type ModelSpan,
} from '../index.js';

describe('chat — maxRetries', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockClientCtor.mockReset();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  maxRetriesRows({
    call: async (extra) =>
      (await chat({ systemPrompt: 's', turns: [{ role: 'user', content: 'q' }], ...extra }))
        .content,
    key: { apiKey: 'sk-test' },
    failEveryTime: (error) => mockStream.mockImplementation(() => failingStream(error)),
    sent: () => mockStream.mock.calls.length,
  });

  it('chatWithTools refuses maxRetries 1.5 before sending', async () => {
    await expect(
      chatWithTools({
        systemPrompt: 's',
        turns: [{ role: 'user', content: 'q' }],
        tools: [
          { name: 'noop', description: 'noop', input_schema: { type: 'object', properties: {} } },
        ],
        apiKey: 'sk-test',
        maxRetries: 1.5,
      })
    ).rejects.toThrow(new RangeError('maxRetries must be a whole number from 0 to 3'));

    expect(mockStream).not.toHaveBeenCalled();
  });
});

describe('chat — progress-only tool turn', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockClientCtor.mockReset();
  });

  it('continues past a progress-only tool_use turn and returns the eventual text', async () => {
    // First turn: the model calls report_progress and stops with no
    // text (what Haiku does). Second turn: the real answer.
    mockStream.mockReturnValueOnce(
      messageStream(
        [
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'report_progress',
            input: { percent: 50, message: 'working' },
          },
        ],
        'tool_use'
      )
    );
    mockStream.mockReturnValueOnce(
      messageStream([{ type: 'text', text: '# README\n' }], 'end_turn')
    );

    const reply = await chat({
      systemPrompt: 'Write the readme.',
      turns: [{ role: 'user', content: 'go' }],
      apiKey: 'sk-test',
      modelClass: 'extraction',
      onProgress: async () => {},
    });

    expect(reply.content).toBe('# README\n');
    // Continued: a second call was made after the progress-only turn.
    expect(mockStream).toHaveBeenCalledTimes(2);
  });

  it('sums usage across the continuation', async () => {
    mockStream.mockReturnValueOnce(
      messageStream(
        [
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'report_progress',
            input: { percent: 30, message: 'x' },
          },
        ],
        'tool_use',
        {
          input_tokens: 5,
          output_tokens: 2,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }
      )
    );
    mockStream.mockReturnValueOnce(
      messageStream([{ type: 'text', text: 'done' }], 'end_turn', {
        input_tokens: 7,
        output_tokens: 3,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      })
    );

    const reply = await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'x' }],
      apiKey: 'sk-test',
      onProgress: async () => {},
    });

    expect(reply.content).toBe('done');
    expect(reply.usage.inputTokens).toBe(12);
    expect(reply.usage.outputTokens).toBe(5);
  });

  it('still throws when a turn has no text and no progress tool to continue on', async () => {
    mockStream.mockReturnValue(messageStream([], 'tool_use'));
    await expect(
      chat({ systemPrompt: 's', turns: [{ role: 'user', content: 'x' }], apiKey: 'sk-test' })
    ).rejects.toThrow(/no text content/);
  });

  it('that empty-response error keeps its message and name, and is recognisable without reading either', async () => {
    mockStream.mockReturnValue(messageStream([], 'tool_use'));
    const rejection = await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'x' }],
      apiKey: 'sk-test',
    }).catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(EmptyResponseError);
    expect((rejection as Error).name).toBe('Error');
    expect((rejection as Error).message).toBe(
      'anthropic.chat: response had no text content (stop_reason=tool_use)'
    );
    expect(classifyLlmError(rejection)).toEqual({ kind: 'empty-response', retryable: false });
  });

  it('returns text-only responses unchanged (no continuation)', async () => {
    mockStream.mockReturnValue(messageStream([{ type: 'text', text: 'hi' }], 'end_turn'));
    const reply = await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'x' }],
      apiKey: 'sk-test',
    });
    expect(reply.content).toBe('hi');
    expect(mockStream).toHaveBeenCalledTimes(1);
  });
});

describe('chat — model pinning (ChatOptions.model)', () => {
  beforeEach(() => mockStream.mockReset());

  it('sends the exact model id when options.model is set, bypassing modelClass resolution entirely', async () => {
    mockStream.mockReturnValue(messageStream([{ type: 'text', text: 'ok' }], 'end_turn'));

    await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'x' }],
      apiKey: 'sk-test',
      modelClass: 'extraction', // would resolve to the Haiku id if honoured
      model: 'claude-pinned-judge-1',
    });

    const request = mockStream.mock.calls[0][0] as { model: string };
    expect(request.model).toBe('claude-pinned-judge-1');
  });

  it('reports the pinned model id on TokenUsage.model, not the class-resolved one', async () => {
    mockStream.mockReturnValue(messageStream([{ type: 'text', text: 'ok' }], 'end_turn'));

    const reply = await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'x' }],
      apiKey: 'sk-test',
      modelClass: 'extraction',
      model: 'claude-pinned-judge-1',
    });

    expect(reply.usage.model).toBe('claude-pinned-judge-1');
  });

  it('falls back to the catalog id resolved from modelClass when options.model is not set — unchanged default', async () => {
    mockStream.mockReturnValue(messageStream([{ type: 'text', text: 'ok' }], 'end_turn'));

    const reply = await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'x' }],
      apiKey: 'sk-test',
      modelClass: 'extraction',
    });

    const request = mockStream.mock.calls[0][0] as { model: string };
    expect(request.model).toBe('claude-haiku-4-5-20251001');
    expect(reply.usage.model).toBe('claude-haiku-4-5-20251001');
  });

  it('chatWithTools also sends the pinned id, not the class-resolved one', async () => {
    mockStream.mockReturnValue(
      messageStream([{ type: 'tool_use', id: 'u1', name: 'noop', input: {} }], 'tool_use')
    );

    const result = await chatWithTools({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'x' }],
      apiKey: 'sk-test',
      modelClass: 'extraction',
      model: 'claude-pinned-judge-1',
      tools: [
        { name: 'noop', description: 'noop', input_schema: { type: 'object', properties: {} } },
      ],
    });

    const request = mockStream.mock.calls[0][0] as { model: string };
    expect(request.model).toBe('claude-pinned-judge-1');
    expect(result.usage.model).toBe('claude-pinned-judge-1');
  });
});

describe('chat — providerRequestId + 5m/1h cache-write split (#70 honesty fix)', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockClientCtor.mockReset();
  });

  it('reports providerRequestId (the message id) and the cache-write 5m/1h split when the response carries them', async () => {
    mockStream.mockReturnValue({
      on: () => {},
      finalMessage: async () => ({
        id: 'msg_01Honest123',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 30,
          cache_read_input_tokens: 0,
          cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
        },
      }),
    });

    const reply = await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'q' }],
      apiKey: 'sk-test',
    });

    expect(reply.usage.providerRequestId).toBe('msg_01Honest123');
    expect(reply.usage.cacheCreationEphemeral5mInputTokens).toBe(10);
    expect(reply.usage.cacheCreationEphemeral1hInputTokens).toBe(20);
  });

  it('leaves providerRequestId and the cache-write split undefined when the response has neither', async () => {
    mockStream.mockReturnValue(messageStream([{ type: 'text', text: 'ok' }], 'end_turn'));

    const reply = await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'q' }],
      apiKey: 'sk-test',
    });

    expect(reply.usage.providerRequestId).toBeUndefined();
    expect(reply.usage.cacheCreationEphemeral5mInputTokens).toBeUndefined();
    expect(reply.usage.cacheCreationEphemeral1hInputTokens).toBeUndefined();
  });
});

describe('chat — maxTokens override (ChatOptions.maxTokens)', () => {
  beforeEach(() => mockStream.mockReset());

  it('sends the caller-supplied maxTokens instead of the adapter default', async () => {
    mockStream.mockReturnValue(messageStream([{ type: 'text', text: 'ok' }], 'end_turn'));

    await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'x' }],
      apiKey: 'sk-test',
      maxTokens: 65536,
    });

    const request = mockStream.mock.calls[0][0] as { max_tokens: number };
    expect(request.max_tokens).toBe(65536);
  });

  it('defaults to 16384 when maxTokens is not supplied — unchanged default behaviour', async () => {
    mockStream.mockReturnValue(messageStream([{ type: 'text', text: 'ok' }], 'end_turn'));

    await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'x' }],
      apiKey: 'sk-test',
    });

    const request = mockStream.mock.calls[0][0] as { max_tokens: number };
    expect(request.max_tokens).toBe(16384);
  });
});

describe('chat — model-span emission', () => {
  beforeEach(() => mockStream.mockReset());
  afterEach(() => setModelSpanSink(null));

  it('emits a model span to the registered sink with scope anthropic.chat', async () => {
    mockStream.mockReturnValue(
      messageStream([{ type: 'text', text: 'hi' }], 'end_turn', {
        input_tokens: 12,
        output_tokens: 8,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      })
    );
    const spans: ModelSpan[] = [];
    setModelSpanSink((s) => spans.push(s));

    await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'x' }],
      apiKey: 'sk-test',
    });

    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      scope: 'anthropic.chat',
      provider: 'anthropic',
      inputTokens: 12,
      outputTokens: 8,
    });
  });

  it('chatWithTools emits a model span with scope anthropic.chatWithTools', async () => {
    mockStream.mockReturnValue(
      messageStream([{ type: 'tool_use', id: 'u1', name: 'noop', input: {} }], 'tool_use', {
        input_tokens: 10,
        output_tokens: 5,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      })
    );
    const spans: ModelSpan[] = [];
    setModelSpanSink((s) => spans.push(s));

    await chatWithTools({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'x' }],
      apiKey: 'sk-test',
      tools: [
        { name: 'noop', description: 'noop', input_schema: { type: 'object', properties: {} } },
      ],
    });

    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      scope: 'anthropic.chatWithTools',
      provider: 'anthropic',
      inputTokens: 10,
      outputTokens: 5,
    });
  });
});
