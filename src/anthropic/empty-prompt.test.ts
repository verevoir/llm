import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// What a request carries for an empty system prompt: no prompt block, so no
// `system` member without a transport prefix and no breakpoint on the prompt.
vi.mock('@anthropic-ai/sdk', () => import('../test-support/anthropic-sdk.js'));

import {
  anthropicStream as mockStream,
  anthropicCtor as mockClientCtor,
  cacheMarksOf,
  failingStream,
  messageStream,
  requestBodies,
} from '../test-support/anthropic-sdk.js';
import type { ToolDef, Turn } from '../index.js';
import { chat, chatWithTools, chatWithToolLoop } from './index.js';
import { resetClientStateForTests } from './client.js';

const TOOL: ToolDef = {
  name: 'noop',
  description: 'noop',
  input_schema: { type: 'object', properties: {} },
};

const toolReply = () =>
  messageStream([{ type: 'tool_use', id: 'u1', name: 'noop', input: {} }], 'tool_use');
const progressReply = () =>
  messageStream(
    [{ type: 'tool_use', id: 'p1', name: 'report_progress', input: { percent: 10, message: 'm' } }],
    'tool_use'
  );
const textReply = () => messageStream([{ type: 'text', text: 'done' }], 'end_turn');

const base = { systemPrompt: '', apiKey: 'sk-test' };
const loopOptions = { ...base, tools: [TOOL], executor: async () => 'ok' };
const question: Turn[] = [{ role: 'user', content: 'q' }];

describe('anthropic empty system prompt', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockClientCtor.mockReset();
  });

  it.each(['default', 'prefix', 'none'] as const)(
    'an empty prompt with no prefix sends no system member on any call shape under cache %s',
    async (cache) => {
      mockStream
        // chat
        .mockReturnValueOnce(textReply())
        // chat with a progress continuation
        .mockReturnValueOnce(progressReply())
        .mockReturnValueOnce(textReply())
        // chatWithTools
        .mockReturnValueOnce(textReply())
        // chatWithToolLoop: two iterations and the final call
        .mockReturnValueOnce(toolReply())
        .mockReturnValueOnce(toolReply())
        .mockReturnValueOnce(textReply());

      await chat({ ...base, cache, turns: question });
      await chat({ ...base, cache, turns: question, onProgress: async () => {} });
      await chatWithTools({ ...base, cache, tools: [TOOL], turns: question });
      await chatWithToolLoop({ ...loopOptions, cache, maxIterations: 2, turns: question });

      const bodies = requestBodies(mockStream);
      expect(bodies.map((b) => 'system' in b)).toEqual(Array(7).fill(false));
    }
  );

  it("chat's progress continuation with an empty prompt still marks its conversation", async () => {
    mockStream.mockReturnValueOnce(progressReply()).mockReturnValueOnce(textReply());

    await chat({ ...base, cache: 'default', turns: question, onProgress: async () => {} });

    expect(requestBodies(mockStream).map(cacheMarksOf)).toEqual([[], ['messages.2.0']]);
  });

  it.each(['default', 'prefix', 'none'] as const)(
    'a prompt of one space is sent as a block, marked unless cache is none, under cache %s',
    async (cache) => {
      mockStream.mockReturnValue(textReply());

      await chat({ ...base, systemPrompt: ' ', cache, turns: question });

      expect(requestBodies(mockStream)[0].system).toEqual([
        cache === 'none'
          ? { type: 'text', text: ' ' }
          : { type: 'text', text: ' ', cache_control: { type: 'ephemeral' } },
      ]);
    }
  );

  it('the tool loop with an empty prompt and no marked turn still marks its last message', async () => {
    mockStream
      .mockReturnValueOnce(toolReply())
      .mockReturnValueOnce(toolReply())
      .mockReturnValueOnce(textReply());

    await chatWithToolLoop({ ...loopOptions, cache: 'default', maxIterations: 2, turns: question });

    expect(requestBodies(mockStream).map(cacheMarksOf)).toEqual([
      ['messages.0.0'],
      ['messages.2.0'],
      ['messages.4.0'],
    ]);
  });

  it('an empty prompt with the last turn marked carries exactly one mark, on that turn', async () => {
    mockStream.mockReturnValue(textReply());

    await chatWithTools({
      ...base,
      cache: 'default',
      tools: [TOOL],
      turns: [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: 'b' },
        { role: 'user', content: 'c', cacheMark: true },
      ],
    });

    expect(requestBodies(mockStream).map(cacheMarksOf)).toEqual([['messages.2.0']]);
  });
});

describe('anthropic empty system prompt on the subscription route', () => {
  const KEYS = [
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_OAUTH_SYSTEM',
    'ANTHROPIC_BASE_URL',
  ];
  const saved: Record<string, string | undefined> = {};
  const noKey = { systemPrompt: '', turns: question };

  beforeEach(() => {
    mockStream.mockReset();
    mockClientCtor.mockReset();
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.ANTHROPIC_OAUTH_SYSTEM = 'Identity.';
    resetClientStateForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetClientStateForTests();
  });

  it.each(['default', 'prefix', 'none'] as const)(
    'an empty prompt on the subscription route sends the identity block alone and unmarked under cache %s',
    async (cache) => {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oat';
      mockStream.mockReturnValue(textReply());

      await chat({ ...noKey, cache });

      expect(requestBodies(mockStream)[0].system).toEqual([{ type: 'text', text: 'Identity.' }]);
    }
  );

  it('after a switch from the subscription to the API key, an empty prompt sends no system member', async () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oat';
    process.env.ANTHROPIC_API_KEY = 'sk-fallback';
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mockStream
      .mockReturnValueOnce(failingStream(Object.assign(new Error('HTTP 401'), { status: 401 })))
      .mockReturnValueOnce(textReply());

    await chat(noKey);

    const bodies = requestBodies(mockStream);
    expect({
      systems: bodies.map((b) => b.system),
      secondHasSystem: 'system' in bodies[1],
    }).toEqual({
      systems: [[{ type: 'text', text: 'Identity.' }], undefined],
      secondHasSystem: false,
    });
  });
});
