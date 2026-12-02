import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Caller-placed cache marks on /vertex, held here as on /anthropic. The edge
// cases of the shared buildRequest (empty-block turns, `cacheMark: false`, the
// four-breakpoint boundary) are held in src/anthropic/cache-mark.test.ts, and
// those of an empty prompt in src/anthropic/empty-prompt.test.ts; the empty
// prompt's own request on /vertex is held below.
vi.mock('@anthropic-ai/vertex-sdk', () => import('../test-support/anthropic-vertex-sdk.js'));
vi.mock('@anthropic-ai/sdk', () => import('../test-support/anthropic-sdk.js'));

import { vertexStream, vertexCtor } from '../test-support/anthropic-vertex-sdk.js';
import {
  anthropicCtor as directCtor,
  anthropicStream as directStream,
  cacheMarksOf,
  messageStream,
  requestBodies,
} from '../test-support/anthropic-sdk.js';
import { chat, chatWithTools, chatWithToolLoop } from './index.js';
import { resetClientForTests } from './client.js';
import { resetClientStateForTests } from '../anthropic/client.js';
import type { ToolDef, Turn } from '../index.js';

const EPHEMERAL = { type: 'ephemeral' };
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

const base = { systemPrompt: 'sys' };
const loopOptions = { ...base, tools: [TOOL], executor: async () => 'ok' };

/** `n` marked string turns. */
const markedTurns = (n: number): Turn[] =>
  Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `t${i}`,
    cacheMark: true,
  }));

const refusal = (n: number) =>
  `Turn.cacheMark: this request would carry ${n} cache breakpoints (system prompt and marked turns); the provider allows at most 4`;

const marksOfRequests = () => requestBodies(vertexStream).map(cacheMarksOf);

const ENV = ['ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION'];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const mock of [vertexStream, vertexCtor, directStream, directCtor]) mock.mockReset();
  resetClientForTests();
  resetClientStateForTests();
  for (const k of ENV) saved[k] = process.env[k];
  process.env.ANTHROPIC_VERTEX_PROJECT_ID = 'proj-a';
  process.env.CLOUD_ML_REGION = 'region-a';
});

afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('vertex caller-placed cache marks', () => {
  it("chat sends a marked turn's last block with cache_control on /vertex", async () => {
    vertexStream.mockReturnValue(textReply());

    await chat({
      ...base,
      turns: [
        { role: 'user', content: 'first', cacheMark: true },
        { role: 'assistant', content: 'second' },
        { role: 'user', content: 'third' },
      ],
    });

    expect(requestBodies(vertexStream)[0].messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'first', cache_control: EPHEMERAL }] },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ]);
  });

  it("chat's progress continuation keeps the caller's mark and adds none of its own on /vertex", async () => {
    vertexStream.mockReturnValueOnce(progressReply()).mockReturnValueOnce(textReply());

    await chat({
      ...base,
      turns: [{ role: 'user', content: 'q', cacheMark: true }],
      onProgress: async () => {},
    });

    expect(marksOfRequests()).toEqual([
      ['system.0', 'messages.0.0'],
      ['system.0', 'messages.0.0'],
    ]);
  });

  it("chatWithToolLoop's later requests keep the caller's mark and add no last-message mark on /vertex", async () => {
    vertexStream
      .mockReturnValueOnce(toolReply())
      .mockReturnValueOnce(toolReply())
      .mockReturnValueOnce(textReply());

    await chatWithToolLoop({
      ...loopOptions,
      maxIterations: 2,
      turns: [{ role: 'user', content: 'go', cacheMark: true }],
    });

    expect(marksOfRequests()).toEqual([
      ['system.0', 'messages.0.0'],
      ['system.0', 'messages.0.0'],
      ['system.0', 'messages.0.0'],
    ]);
  });

  it('chatWithTools marks the last blocks of exactly the marked turns on /vertex', async () => {
    vertexStream.mockReturnValue(textReply());

    await chatWithTools({
      ...base,
      tools: [TOOL],
      turns: [
        { role: 'user', content: 'a', cacheMark: true },
        { role: 'assistant', content: 'b' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'c1' },
            { type: 'text', text: 'c2' },
          ],
          cacheMark: true,
        },
      ],
    });

    expect(marksOfRequests()).toEqual([['system.0', 'messages.0.0', 'messages.2.1']]);
  });

  it("cache 'none' places no marks, however many turns are marked, on /vertex", async () => {
    vertexStream.mockReturnValue(textReply());

    await chat({ ...base, cache: 'none', turns: markedTurns(5) });

    expect(marksOfRequests()).toEqual([[]]);
  });

  it("cache 'prefix' keeps the caller's mark on /vertex", async () => {
    vertexStream.mockReturnValueOnce(toolReply()).mockReturnValueOnce(textReply());

    await chatWithToolLoop({
      ...loopOptions,
      cache: 'prefix',
      turns: [{ role: 'user', content: 'go', cacheMark: true }],
    });

    expect(marksOfRequests()).toEqual([
      ['system.0', 'messages.0.0'],
      ['system.0', 'messages.0.0'],
    ]);
  });

  it('an unmarked request carries the marks the adapter places by itself, on every call shape on /vertex', async () => {
    const turns: Turn[] = [{ role: 'user', content: 'q' }];
    const sysBlock = { type: 'text', text: 'sys', cache_control: EPHEMERAL };
    vertexStream
      .mockReturnValueOnce(textReply())
      .mockReturnValueOnce(progressReply())
      .mockReturnValueOnce(textReply())
      .mockReturnValueOnce(textReply())
      .mockReturnValueOnce(toolReply())
      .mockReturnValueOnce(toolReply())
      .mockReturnValueOnce(textReply());

    await chat({ ...base, turns });
    await chat({ ...base, turns, onProgress: async () => {} });
    await chatWithTools({ ...base, tools: [TOOL], turns });
    await chatWithToolLoop({ ...loopOptions, maxIterations: 2, turns });

    const bodies = requestBodies(vertexStream);
    expect({
      systems: bodies.map((b) => b.system),
      firstMessages: bodies[0].messages,
      chatWithToolsMessages: bodies[3].messages,
      marks: bodies.map(cacheMarksOf),
    }).toEqual({
      systems: bodies.map(() => [sysBlock]),
      firstMessages: [{ role: 'user', content: 'q' }],
      chatWithToolsMessages: [{ role: 'user', content: 'q' }],
      marks: [
        ['system.0'],
        ['system.0'],
        ['system.0', 'messages.2.0'],
        ['system.0'],
        ['system.0', 'messages.0.0'],
        ['system.0', 'messages.2.0'],
        ['system.0', 'messages.4.0'],
      ],
    });
  });

  it('an empty prompt sends no system member, and a marked last turn is its one mark, on /vertex', async () => {
    vertexStream.mockReturnValue(textReply());

    await chat({
      systemPrompt: '',
      turns: [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: 'b' },
        { role: 'user', content: 'c', cacheMark: true },
      ],
    });

    const body = requestBodies(vertexStream)[0];
    expect({ hasSystem: 'system' in body, marks: cacheMarksOf(body) }).toEqual({
      hasSystem: false,
      marks: ['messages.2.0'],
    });
  });

  it.each([
    ['chat', (turns: Turn[]) => chat({ ...base, turns })],
    ['chatWithTools', (turns: Turn[]) => chatWithTools({ ...base, tools: [TOOL], turns })],
    ['chatWithToolLoop', (turns: Turn[]) => chatWithToolLoop({ ...loopOptions, turns })],
  ])('%s refuses a fifth breakpoint before any request is sent on /vertex', async (_name, call) => {
    vertexStream.mockReturnValue(textReply());

    const message = await call(markedTurns(4)).catch((e: Error) => e.message);

    expect({
      message,
      streamCalls: vertexStream.mock.calls.length,
      ctorCalls: vertexCtor.mock.calls.length,
    }).toEqual({ message: refusal(5), streamCalls: 0, ctorCalls: 0 });
  });
});
