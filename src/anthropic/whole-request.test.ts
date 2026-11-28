import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@anthropic-ai/sdk', () => import('../test-support/anthropic-sdk.js'));

import Anthropic, {
  APIConnectionTimeoutError,
  anthropicCreate as mockCreate,
  anthropicCtor as mockCtor,
  anthropicStream as mockStream,
  failingStream,
  messageOf,
  streamOf,
  unansweredCreate,
  withRequestId,
} from '../test-support/anthropic-sdk.js';
import { spanExporter } from '../test-support/spans.js';
import { chat, chatWithToolLoop, chatWithTools } from './index.js';
import { resetClientStateForTests } from './client.js';
import { MAX_WHOLE_REQUEST_TIMEOUT_MS } from './adapter.js';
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
  mockCtor.mockReset();
  spanExporter.reset();
});

/** A stream that hands `block` to its `contentBlock` listener, then ends with `message`. */
const streamEmitting = (block: Record<string, unknown>, message: Record<string, unknown>) => ({
  on: (event: string, listener: (b: unknown) => void) => {
    if (event === 'contentBlock') listener(block);
  },
  finalMessage: async () => message,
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

  it.each([1, 1_234_567, MAX_WHOLE_REQUEST_TIMEOUT_MS])(
    'with a wholeRequestTimeoutMs of %s, passes exactly that timeout',
    async (wholeRequestTimeoutMs) => {
      mockCreate.mockResolvedValue(textReply('ok'));

      await chat({ ...BASE, stream: false, wholeRequestTimeoutMs });

      expect(mockCreate.mock.calls[0][1]).toEqual({ timeout: wholeRequestTimeoutMs });
    }
  );

  it.each([
    0,
    -1,
    1.5,
    MAX_WHOLE_REQUEST_TIMEOUT_MS + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '60000' as unknown as number,
  ])(
    'refuses a wholeRequestTimeoutMs of %s before a client is built or a request sent',
    async (wholeRequestTimeoutMs) => {
      const outcome = await outcomeOf(chat({ ...BASE, stream: false, wholeRequestTimeoutMs }));

      expect({
        outcome,
        clients: mockCtor.mock.calls.length,
        create: mockCreate.mock.calls.length,
        stream: mockStream.mock.calls.length,
      }).toEqual({
        outcome: `ChatOptions.wholeRequestTimeoutMs must be a whole number of milliseconds from 1 to ${MAX_WHOLE_REQUEST_TIMEOUT_MS}; got ${String(wholeRequestTimeoutMs)}`,
        clients: 0,
        create: 0,
        stream: 0,
      });
    }
  );

  it.each(['false', 0, null] as unknown as boolean[])(
    'refuses a stream of %s before a client is built or a request sent',
    async (stream) => {
      const outcome = await outcomeOf(chat({ ...BASE, stream }));

      expect({
        outcome,
        clients: mockCtor.mock.calls.length,
        create: mockCreate.mock.calls.length,
        stream: mockStream.mock.calls.length,
      }).toEqual({
        outcome: `ChatOptions.stream must be a boolean; got ${String(stream)}`,
        clients: 0,
        create: 0,
        stream: 0,
      });
    }
  );

  it.each([undefined, true])(
    'with stream %s, streams and returns though wholeRequestTimeoutMs is 0, and gives the stream no timeout',
    async (stream) => {
      mockStream.mockReturnValue(streamOf(textReply('streamed')));

      const reply = await chat({ ...BASE, stream, wholeRequestTimeoutMs: 0 });

      expect({
        content: reply.content,
        streamArgs: mockStream.mock.calls.map((args) => args.length),
        create: mockCreate.mock.calls.length,
      }).toEqual({ content: 'streamed', streamArgs: [1], create: 0 });
    }
  );

  it('sends a whole request that times out again at once, 1 + TIMEOUT_RETRIES times, then fails as a timeout', async () => {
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

  it("ends a whole request in flight on abort, with the caller's reason, no retry and no usage recorded", async () => {
    mockCreate.mockImplementation(unansweredCreate);
    const controller = new AbortController();
    const reason = new Error('caller stopped');
    const onRetry = vi.fn(async () => {});
    const onUsage = vi.fn(async () => {});

    const pending = chat({
      ...BASE,
      stream: false,
      abortSignal: controller.signal,
      onRetry,
      onUsage,
    });
    await vi.waitFor(() => expect(mockCreate).toHaveBeenCalled());
    controller.abort(reason);
    const error = await pending.catch((err: unknown) => err);

    expect({
      error,
      create: mockCreate.mock.calls.length,
      retries: onRetry.mock.calls.length,
      usage: onUsage.mock.calls.length,
    }).toEqual({ error: reason, create: 1, retries: 0, usage: 0 });
  });

  it.each([
    ['whole', 'req_1', 'req_1'],
    ['whole', undefined, 'msg_1'],
    ['streamed', 'req_1', 'req_1'],
    ['streamed', undefined, 'msg_1'],
  ] as const)(
    'reports a %s reply with request-id header %s as providerRequestId %s, on the usage and the span',
    async (path, requestId, expected) => {
      const message = { ...textReply('ok'), id: 'msg_1' };
      mockCreate.mockResolvedValue(requestId ? withRequestId(message, requestId) : message);
      mockStream.mockReturnValue(streamOf(message, requestId));

      const reply = await chat({ ...BASE, stream: path === 'streamed' });

      expect({
        usage: reply.usage.providerRequestId,
        span: spanExporter.getFinishedSpans()[0].attributes[ATTR_VEREVOIR_PROVIDER_REQUEST_ID],
      }).toEqual({ usage: expected, span: expected });
    }
  );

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

describe('onProgress on a stream (no stream option)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs what onProgress throws as 'reportProgress: onProgress callback threw', and answers", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const thrown = new Error('progress sink down');
    const block = { type: 'tool_use', id: 'p1', name: 'report_progress', input: { percent: 5 } };
    mockStream.mockReturnValue(streamEmitting(block, textReply('done')));

    const reply = await chat({
      ...BASE,
      onProgress: async () => {
        throw thrown;
      },
    });
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());

    expect({ content: reply.content, warnings: warn.mock.calls }).toEqual({
      content: 'done',
      warnings: [['reportProgress: onProgress callback threw', thrown]],
    });
  });

  it("reports a report_progress call with no input as percent 50 and message '…'", async () => {
    const block = { type: 'tool_use', id: 'p1', name: 'report_progress' };
    mockStream.mockReturnValue(streamEmitting(block, textReply('done')));
    const onProgress = vi.fn(async () => {});

    const reply = await chat({ ...BASE, onProgress });

    expect({ content: reply.content, progress: onProgress.mock.calls }).toEqual({
      content: 'done',
      progress: [[{ percent: 50, message: '…' }]],
    });
  });
});

describe('a whole request on the subscription token (ChatOptions.stream)', () => {
  const KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];
  const saved: Record<string, string | undefined> = {};
  const OAUTH = { systemPrompt: 's', turns: [{ role: 'user' as const, content: 'q' }] };

  beforeEach(() => {
    mockCtor.mockReset();
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oat-token';
    process.env.ANTHROPIC_API_KEY = 'sk-fallback';
    resetClientStateForTests();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetClientStateForTests();
    vi.restoreAllMocks();
  });

  it('after a 401, sends the rebuilt request whole on the metered-key client', async () => {
    mockCreate
      .mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { status: 401 }))
      .mockResolvedValueOnce(textReply('on the key'));

    const reply = await chat({ ...OAUTH, stream: false });

    const systems = mockCreate.mock.calls.map(
      ([request]) => (request as { system: { text: string }[] }).system.length
    );
    expect({
      content: reply.content,
      route: reply.usage.route,
      clients: mockCtor.mock.calls.map(([opts]) => (opts as { apiKey: unknown }).apiKey),
      systems,
      stream: mockStream.mock.calls.length,
    }).toEqual({
      content: 'on the key',
      route: 'api-key',
      clients: [null, 'sk-fallback'],
      systems: [2, 1],
      stream: 0,
    });
  });

  it('rejects with an abort reason whose text names a 401 and does not move to the metered key', async () => {
    mockCreate.mockImplementation(unansweredCreate);
    const controller = new AbortController();
    const reason = new Error('401 unauthorized');

    const pending = chat({ ...OAUTH, stream: false, abortSignal: controller.signal });
    await vi.waitFor(() => expect(mockCreate).toHaveBeenCalled());
    controller.abort(reason);
    const error = await pending.catch((err: unknown) => err);

    expect({
      error,
      create: mockCreate.mock.calls.length,
      clients: mockCtor.mock.calls.length,
      fallbackWarnings: vi.mocked(process.stderr.write).mock.calls.length,
    }).toEqual({
      error: reason,
      create: 1,
      clients: 1,
      fallbackWarnings: 0,
    });
  });

  it('streamed, rejects with an abort reason whose text names a 401, given in the wait after a 503, and does not move to the metered key', async () => {
    const overloaded = Object.assign(new Error('overloaded'), { status: 503 });
    mockStream.mockReturnValue(failingStream(overloaded));
    const controller = new AbortController();
    const reason = new Error('401 unauthorized');

    const pending = chat({ ...OAUTH, abortSignal: controller.signal });
    await vi.waitFor(() => expect(mockStream).toHaveBeenCalled());
    controller.abort(reason);
    const error = await pending.catch((err: unknown) => err);

    expect({
      error,
      streams: mockStream.mock.calls.length,
      clients: mockCtor.mock.calls.length,
      fallbackWarnings: vi.mocked(process.stderr.write).mock.calls.length,
    }).toEqual({ error: reason, streams: 1, clients: 1, fallbackWarnings: 0 });
  });

  it('streamed, rejects with the 401 a stream fails with after the abort, and does not move to the metered key', async () => {
    let fail: (err: unknown) => void = () => {};
    mockStream.mockReturnValue({
      on: () => {},
      finalMessage: () => new Promise((_resolve, reject) => (fail = reject)),
    });
    const controller = new AbortController();
    const unauthorized = Object.assign(new Error('unauthorized'), { status: 401 });

    const pending = chat({ ...OAUTH, abortSignal: controller.signal });
    await vi.waitFor(() => expect(mockStream).toHaveBeenCalled());
    controller.abort(new Error('the caller gave up'));
    fail(unauthorized);
    const error = await pending.catch((err: unknown) => err);

    expect({
      error,
      streams: mockStream.mock.calls.length,
      clients: mockCtor.mock.calls.length,
      fallbackWarnings: vi.mocked(process.stderr.write).mock.calls.length,
    }).toEqual({ error: unauthorized, streams: 1, clients: 1, fallbackWarnings: 0 });
  });
});
