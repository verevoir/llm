import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@anthropic-ai/sdk', () => import('../test-support/anthropic-sdk.js'));

import {
  anthropicCreate,
  anthropicCtor,
  anthropicStream,
  messageOf,
  streamOf,
} from '../test-support/anthropic-sdk.js';
import { chat, chatWithTools, chatWithToolLoop } from './index.js';
import { resetClientStateForTests } from './client.js';
import type { ChatOptions, TokenUsage, ToolDef } from '../index.js';

const FULL = {
  input_tokens: 10,
  output_tokens: 5,
  cache_creation_input_tokens: 3,
  cache_read_input_tokens: 2,
};

const TOOL: ToolDef = {
  name: 'lookup',
  description: 'look something up',
  input_schema: { type: 'object', properties: {} },
};

const BASE: ChatOptions = {
  apiKey: 'sk-test',
  systemPrompt: 'sys',
  turns: [{ role: 'user', content: 'hello' }],
};

const without = (...fields: string[]) =>
  Object.fromEntries(Object.entries(FULL).filter(([k]) => !fields.includes(k)));

const textReply = (usage: object) => messageOf([{ type: 'text', text: 'ok' }], 'end_turn', usage);
const toolReply = (usage: object) =>
  messageOf([{ type: 'tool_use', id: 'tu_1', name: 'lookup', input: {} }], 'tool_use', usage);
const progressReply = (usage: object) =>
  messageOf(
    [{ type: 'tool_use', id: 'tu_p', name: 'report_progress', input: { percent: 50 } }],
    'tool_use',
    usage
  );

const counts = (u: TokenUsage) => ({
  inputTokens: u.inputTokens,
  outputTokens: u.outputTokens,
  cacheCreationInputTokens: u.cacheCreationInputTokens,
  cacheReadInputTokens: u.cacheReadInputTokens,
});

beforeEach(() => {
  anthropicStream.mockReset();
  anthropicCreate.mockReset();
  anthropicCtor.mockReset();
  resetClientStateForTests();
});

describe('@verevoir/llm/anthropic — unreported usage counts', () => {
  it('a reply with no cache_read_input_tokens lists cacheReadInputTokens and returns 0 for it', async () => {
    anthropicStream.mockReturnValue(streamOf(textReply(without('cache_read_input_tokens'))));

    const reply = await chat(BASE);

    expect({
      cacheReadInputTokens: reply.usage.cacheReadInputTokens,
      unreported: reply.usage.unreported,
    }).toEqual({ cacheReadInputTokens: 0, unreported: ['cacheReadInputTokens'] });
  });

  it('a count reported as 0 is not listed', async () => {
    anthropicStream.mockReturnValue(
      streamOf(
        textReply({
          ...without('cache_creation_input_tokens'),
          cache_read_input_tokens: 0,
        })
      )
    );

    const reply = await chat(BASE);

    expect(reply.usage.unreported).toEqual(['cacheCreationInputTokens']);
  });

  it('a count the provider sends as null is listed and returns 0', async () => {
    anthropicStream.mockReturnValue(
      streamOf(textReply({ ...FULL, cache_creation_input_tokens: null }))
    );

    const reply = await chat(BASE);

    expect({
      cacheCreationInputTokens: reply.usage.cacheCreationInputTokens,
      unreported: reply.usage.unreported,
    }).toEqual({ cacheCreationInputTokens: 0, unreported: ['cacheCreationInputTokens'] });
  });

  it('several missing counts are listed in UsageCountName order', async () => {
    anthropicStream.mockReturnValue(
      streamOf(textReply(without('cache_read_input_tokens', 'input_tokens')))
    );

    const reply = await chat(BASE);

    expect(reply.usage.unreported).toEqual(['inputTokens', 'cacheReadInputTokens']);
  });

  it('a reply carrying all four counts leaves unreported absent', async () => {
    anthropicStream.mockReturnValue(streamOf(textReply(FULL)));

    const reply = await chat(BASE);

    expect({ counts: counts(reply.usage), hasUnreported: 'unreported' in reply.usage }).toEqual({
      counts: {
        inputTokens: 10,
        outputTokens: 5,
        cacheCreationInputTokens: 3,
        cacheReadInputTokens: 2,
      },
      hasUnreported: false,
    });
  });

  it('a two-call tool loop lists in its sum each count either call left out, and each onUsage lists only its own', async () => {
    anthropicStream
      .mockReturnValueOnce(streamOf(toolReply(without('cache_read_input_tokens'))))
      .mockReturnValueOnce(streamOf(textReply(without('input_tokens'))));
    const perCall: (readonly string[] | undefined)[] = [];

    const result = await chatWithToolLoop({
      ...BASE,
      tools: [TOOL],
      executor: async () => 'found',
      onUsage: async (u) => {
        perCall.push(u.unreported);
      },
    });

    expect({ sum: result.usage.unreported, perCall }).toEqual({
      sum: ['inputTokens', 'cacheReadInputTokens'],
      perCall: [['cacheReadInputTokens'], ['inputTokens']],
    });
  });

  it('a chat continued after a progress-only reply lists the count its first call left out in the sum, not in the second call onUsage', async () => {
    anthropicStream
      .mockReturnValueOnce(streamOf(progressReply(without('cache_read_input_tokens'))))
      .mockReturnValueOnce(streamOf(textReply(FULL)));
    const perCall: (readonly string[] | undefined)[] = [];

    const reply = await chat({
      ...BASE,
      onProgress: async () => {},
      onUsage: async (u) => {
        perCall.push(u.unreported);
      },
    });

    expect({ sum: reply.usage.unreported, perCall }).toEqual({
      sum: ['cacheReadInputTokens'],
      perCall: [['cacheReadInputTokens'], undefined],
    });
  });

  it.each([
    ['chat', (o: ChatOptions) => chat(o)],
    ['chatWithTools', (o: ChatOptions) => chatWithTools({ ...o, tools: [TOOL] })],
    [
      'chatWithToolLoop',
      (o: ChatOptions) => chatWithToolLoop({ ...o, tools: [TOOL], executor: async () => 'found' }),
    ],
  ])('%s: the same reply whole or streamed gives the same unreported list', async (_name, call) => {
    const reply = () => textReply(without('cache_creation_input_tokens'));
    anthropicCreate.mockResolvedValue(reply());
    anthropicStream.mockReturnValue(streamOf(reply()));

    const whole = await call({ ...BASE, stream: false });
    const streamed = await call(BASE);

    expect({ whole: whole.usage.unreported, streamed: streamed.usage.unreported }).toEqual({
      whole: ['cacheCreationInputTokens'],
      streamed: ['cacheCreationInputTokens'],
    });
  });
});
