import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { maxRetriesRows } from '../test-support/fetch-driver.js';

// Mock the OpenAI SDK before importing the adapter. Each test sets
// up the fake `responses.create` to return a controlled Response
// shape.
vi.mock('openai', () => import('../test-support/openai-sdk.js'));

import {
  responsesCreate as mockCreate,
  openaiCtor as mockClientCtor,
  response,
} from '../test-support/openai-sdk.js';
import { chat } from './index.js';
import { UnsupportedContentBlockError, type ContentBlock, type TokenUsage } from '../index.js';

/** A Responses API reply, `completed` with no tokens unless given. */
const fakeResponse = (
  outputText: string,
  status = 'completed',
  usage: Record<string, unknown> = { input_tokens: 0, output_tokens: 0 }
) => response({ outputText, status, usage });

describe('openai.chat — maxRetries', () => {
  beforeEach(() => {
    mockCreate.mockReset();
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
    failEveryTime: (error) => mockCreate.mockRejectedValue(error),
    sent: () => mockCreate.mock.calls.length,
  });
});

describe('openai.chat — providerRequestId (#70 honesty fix)', () => {
  beforeEach(() => {
    mockCreate.mockReset();
    mockClientCtor.mockReset();
  });

  it("reports providerRequestId from the response object's own id field", async () => {
    mockCreate.mockResolvedValueOnce({
      id: 'resp_honest123',
      output_text: 'ok',
      status: 'completed',
      usage: { input_tokens: 10, output_tokens: 5 },
    });

    const reply = await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'q' }],
      apiKey: 'sk-test',
    });

    expect(reply.usage.providerRequestId).toBe('resp_honest123');
  });

  it('leaves providerRequestId undefined when the response has no id', async () => {
    mockCreate.mockResolvedValueOnce(fakeResponse('ok'));

    const reply = await chat({
      systemPrompt: 's',
      turns: [{ role: 'user', content: 'q' }],
      apiKey: 'sk-test',
    });

    expect(reply.usage.providerRequestId).toBeUndefined();
  });
});

describe('openai.chat', () => {
  beforeEach(() => {
    mockCreate.mockReset();
    mockClientCtor.mockReset();
  });

  it('returns the model text + usage from a single-shot call', async () => {
    mockCreate.mockResolvedValue(
      fakeResponse('Hello from GPT.', 'completed', {
        input_tokens: 12,
        output_tokens: 8,
      })
    );

    const result = await chat({
      systemPrompt: 'You are helpful.',
      turns: [{ role: 'user', content: 'hi' }],
      apiKey: 'sk-test',
    });

    expect(result.content).toBe('Hello from GPT.');
    expect(result.stopReason).toBe('completed');
    expect(result.usage.provider).toBe('openai');
    expect(result.usage.model).toBe('gpt-5');
    expect(result.usage.direction).toBe('reasoning');
    expect(result.usage.inputTokens).toBe(12);
    expect(result.usage.outputTokens).toBe(8);
    // Single credential mechanism for this adapter — route is a constant,
    // not computed, but the caller-visible field must still be checked.
    expect(result.usage.route).toBe('api-key');
  });

  it('passes turn role + content through to responses.create as input array', async () => {
    mockCreate.mockResolvedValue(fakeResponse('ok'));

    await chat({
      systemPrompt: 'sys',
      turns: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'second' },
      ],
      apiKey: 'sk-test',
    });

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const call = mockCreate.mock.calls[0][0];
    expect(call.input).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'second' },
    ]);
    expect(call.instructions).toBe('sys');
  });

  it('picks the extraction model when modelClass is extraction', async () => {
    mockCreate.mockResolvedValue(fakeResponse('ok'));

    const result = await chat({
      systemPrompt: 'sys',
      turns: [{ role: 'user', content: 'q' }],
      apiKey: 'sk-test',
      modelClass: 'extraction',
    });

    expect(mockCreate.mock.calls[0][0].model).toBe('gpt-5-mini');
    expect(result.usage.model).toBe('gpt-5-mini');
    expect(result.usage.direction).toBe('extraction');
  });

  it('captures cached_tokens from input_tokens_details into cacheReadInputTokens', async () => {
    mockCreate.mockResolvedValue(
      fakeResponse('reply', 'completed', {
        input_tokens: 100,
        output_tokens: 50,
        input_tokens_details: { cached_tokens: 30 },
      })
    );
    const onUsage = vi.fn<(u: TokenUsage) => Promise<void>>(async () => {});

    await chat({
      systemPrompt: 'sys',
      turns: [{ role: 'user', content: 'q' }],
      apiKey: 'sk-test',
      onUsage,
    });

    expect(onUsage).toHaveBeenCalledTimes(1);
    const usage = onUsage.mock.calls[0][0];
    expect(usage.provider).toBe('openai');
    expect(usage.inputTokens).toBe(100);
    expect(usage.outputTokens).toBe(50);
    expect(usage.cacheReadInputTokens).toBe(30);
  });

  it('throws the abort reason when the signal is already aborted', async () => {
    const controller = new AbortController();
    const reason = new Error('budget exceeded before call');
    controller.abort(reason);

    await expect(
      chat({
        systemPrompt: 'sys',
        turns: [{ role: 'user', content: 'q' }],
        apiKey: 'sk-test',
        abortSignal: controller.signal,
      })
    ).rejects.toBe(reason);

    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('throws when no turns are supplied', async () => {
    await expect(
      chat({
        systemPrompt: 'sys',
        turns: [],
        apiKey: 'sk-test',
      })
    ).rejects.toThrow(/at least one turn/);
  });

  it('a user turn carrying an image block throws UnsupportedContentBlockError naming the provider and "image" — caller error, never a silent drop', async () => {
    const imageBlock: ContentBlock = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'abc' },
    };
    try {
      await chat({
        systemPrompt: 'sys',
        turns: [{ role: 'user', content: [imageBlock] }],
        apiKey: 'sk-test',
      });
      throw new Error('expected to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(UnsupportedContentBlockError);
      expect((err as UnsupportedContentBlockError).provider).toBe('openai');
      expect((err as UnsupportedContentBlockError).blockType).toBe('image');
    }
    // Thrown before the SDK is ever called — not a provider-side rejection.
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
