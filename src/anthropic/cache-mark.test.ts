import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@anthropic-ai/sdk', () => import('../test-support/anthropic-sdk.js'));

import {
  anthropicStream as mockStream,
  anthropicCtor as mockClientCtor,
  cacheMarksOf,
  messageStream,
  requestBodies,
} from '../test-support/anthropic-sdk.js';
import type { ToolDef, Turn } from '../index.js';
import { chat, chatWithTools, chatWithToolLoop } from './index.js';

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

const base = { systemPrompt: 'sys', apiKey: 'sk-test' };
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

/** The system prompt's mark and the marks of three caller-marked turns. */
const FOUR_MARKS = ['system.0', 'messages.0.0', 'messages.1.0', 'messages.2.0'];

const marksOfRequests = () => requestBodies(mockStream).map(cacheMarksOf);

describe('anthropic caller-placed cache marks', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockClientCtor.mockReset();
  });

  it('chatWithTools marks the last blocks of exactly the marked turns', async () => {
    mockStream.mockReturnValue(textReply());

    await chatWithTools({
      ...base,
      tools: [TOOL],
      turns: [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: 'b', cacheMark: true },
        { role: 'user', content: 'c' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'd1' },
            { type: 'text', text: 'd2' },
          ],
          cacheMark: true,
        },
      ],
    });

    expect(marksOfRequests()).toEqual([['system.0', 'messages.1.0', 'messages.3.1']]);
  });

  it("chat sends a marked turn's last block with cache_control", async () => {
    mockStream.mockReturnValue(textReply());

    await chat({
      ...base,
      turns: [
        { role: 'user', content: 'first', cacheMark: true },
        { role: 'assistant', content: 'second' },
        { role: 'user', content: 'third' },
      ],
    });

    expect(requestBodies(mockStream)[0].messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'first', cache_control: EPHEMERAL }] },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ]);
  });

  it("chat's progress continuation keeps the caller's mark and adds none of its own", async () => {
    mockStream.mockReturnValueOnce(progressReply()).mockReturnValueOnce(textReply());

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

  it("chatWithToolLoop's later iterations keep the caller's mark and add no last-message mark", async () => {
    mockStream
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

  it('a marked turn with no blocks still stops the adapter from marking the last message', async () => {
    mockStream.mockReturnValueOnce(progressReply()).mockReturnValueOnce(textReply());

    await chat({
      ...base,
      turns: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: [], cacheMark: true },
        { role: 'user', content: 'go' },
      ],
      onProgress: async () => {},
    });

    expect(marksOfRequests()[1]).toEqual(['system.0']);
  });

  it('cacheMark false leaves the turn unmarked, so the adapter marks the last message of a tool loop', async () => {
    mockStream.mockReturnValueOnce(textReply());

    await chatWithToolLoop({
      ...loopOptions,
      turns: [{ role: 'user', content: 'go', cacheMark: false }],
    });

    expect(marksOfRequests()).toEqual([['system.0', 'messages.0.0']]);
  });

  it("cache 'none' places no marks, however many turns are marked", async () => {
    mockStream.mockReturnValue(textReply());

    await chat({ ...base, cache: 'none', turns: markedTurns(5) });

    expect(marksOfRequests()).toEqual([[]]);
  });

  it("cache 'prefix' keeps the caller's mark", async () => {
    mockStream.mockReturnValueOnce(toolReply()).mockReturnValueOnce(textReply());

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

  it('a request at four breakpoints is sent', async () => {
    mockStream.mockReturnValue(textReply());

    await chat({ ...base, turns: markedTurns(3) });

    expect(marksOfRequests()).toEqual([FOUR_MARKS]);
  });

  it('a marked turn with no blocks places nothing and is not counted', async () => {
    mockStream.mockReturnValue(textReply());

    await chat({
      ...base,
      turns: [...markedTurns(3), { role: 'assistant', content: [], cacheMark: true }],
    });

    expect(marksOfRequests()).toEqual([FOUR_MARKS]);
  });

  it('a marked empty-string turn is sent as a marked text block', async () => {
    mockStream.mockReturnValue(textReply());

    await chat({ ...base, turns: [{ role: 'user', content: '', cacheMark: true }] });

    expect(requestBodies(mockStream)[0].messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '', cache_control: EPHEMERAL }] },
    ]);
  });

  it('a marked empty-string turn is counted against the limit', async () => {
    mockStream.mockReturnValue(textReply());

    const result = chat({
      ...base,
      turns: [...markedTurns(3), { role: 'assistant', content: '', cacheMark: true }],
    }).catch((e: Error) => e.message);

    expect(await result).toBe(refusal(5));
  });

  it("cache 'prefix' still counts the caller's marks against the limit", async () => {
    mockStream.mockReturnValue(textReply());

    const message = await chat({ ...base, cache: 'prefix', turns: markedTurns(4) }).catch(
      (e: Error) => e.message
    );

    expect({ message, streamCalls: mockStream.mock.calls.length }).toEqual({
      message: refusal(5),
      streamCalls: 0,
    });
  });

  it('an empty system prompt is not counted: four marked turns are sent with four marks, and a fifth is refused with the count 5', async () => {
    mockStream.mockReturnValue(textReply());

    await chat({ ...base, systemPrompt: '', turns: markedTurns(4) });
    const message = await chat({ ...base, systemPrompt: '', turns: markedTurns(5) }).catch(
      (e: Error) => e.message
    );

    expect({
      marks: marksOfRequests(),
      message,
      streamCalls: mockStream.mock.calls.length,
    }).toEqual({
      marks: [['messages.0.0', 'messages.1.0', 'messages.2.0', 'messages.3.0']],
      message: refusal(5),
      streamCalls: 1,
    });
  });

  it.each([
    ['chat', (turns: Turn[]) => chat({ ...base, turns })],
    ['chatWithTools', (turns: Turn[]) => chatWithTools({ ...base, tools: [TOOL], turns })],
    ['chatWithToolLoop', (turns: Turn[]) => chatWithToolLoop({ ...loopOptions, turns })],
  ])(
    '%s refuses a fifth breakpoint (the system prompt plus four marked turns) before any request is sent',
    async (_name, call) => {
      mockStream.mockReturnValue(textReply());

      const message = await call(markedTurns(4)).catch((e: Error) => e.message);

      expect({
        message,
        streamCalls: mockStream.mock.calls.length,
        ctorCalls: mockClientCtor.mock.calls.length,
      }).toEqual({ message: refusal(5), streamCalls: 0, ctorCalls: 0 });
    }
  );

  it.each([
    ['chat', (turns: Turn[]) => chat({ ...base, turns, maxRetries: -1 })],
    [
      'chatWithTools',
      (turns: Turn[]) => chatWithTools({ ...base, tools: [TOOL], turns, maxRetries: -1 }),
    ],
    [
      'chatWithToolLoop',
      (turns: Turn[]) => chatWithToolLoop({ ...loopOptions, turns, maxRetries: -1 }),
    ],
  ])(
    '%s given a fifth breakpoint and a maxRetries out of range refuses for the breakpoints',
    async (_name, call) => {
      const message = await call(markedTurns(4)).catch((e: Error) => e.message);

      expect(message).toBe(refusal(5));
    }
  );

  it('an unmarked request carries the marks the adapter places by itself, on every call shape', async () => {
    const turns: Turn[] = [{ role: 'user', content: 'q' }];
    const sysBlock = { type: 'text', text: 'sys', cache_control: EPHEMERAL };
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

    await chat({ ...base, turns });
    await chat({ ...base, turns, onProgress: async () => {} });
    await chatWithTools({ ...base, tools: [TOOL], turns });
    await chatWithToolLoop({ ...loopOptions, maxIterations: 2, turns });

    const bodies = requestBodies(mockStream);
    expect({
      systems: bodies.map((b) => b.system),
      firstMessages: bodies[0].messages,
      continuationMessages: bodies[2].messages.slice(0, 1),
      chatWithToolsMessages: bodies[3].messages,
      marks: bodies.map(cacheMarksOf),
    }).toEqual({
      systems: bodies.map(() => [sysBlock]),
      firstMessages: [{ role: 'user', content: 'q' }],
      continuationMessages: [{ role: 'user', content: 'q' }],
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
});
