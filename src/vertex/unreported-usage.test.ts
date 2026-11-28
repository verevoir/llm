import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@anthropic-ai/vertex-sdk', () => import('../test-support/anthropic-vertex-sdk.js'));
vi.mock('@anthropic-ai/sdk', () => import('../test-support/anthropic-sdk.js'));

import { vertexCreate, vertexCtor, vertexStream } from '../test-support/anthropic-vertex-sdk.js';
import {
  anthropicCreate,
  anthropicCtor,
  anthropicStream,
  messageOf,
  streamOf,
} from '../test-support/anthropic-sdk.js';
import * as vertex from './index.js';
import * as direct from '../anthropic/index.js';
import { resetClientForTests } from './client.js';
import { resetClientStateForTests } from '../anthropic/client.js';
import type { ChatOptions, ToolDef } from '../index.js';

const TOOL: ToolDef = {
  name: 'lookup',
  description: 'look something up',
  input_schema: { type: 'object', properties: {} },
};

const BASE: ChatOptions = {
  systemPrompt: 'sys',
  turns: [{ role: 'user', content: 'hello' }],
};

const reply = () =>
  messageOf([{ type: 'text', text: 'ok' }], 'end_turn', {
    input_tokens: 10,
    output_tokens: 5,
    cache_creation_input_tokens: 3,
  });

const ENV = [
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'CLOUD_ML_REGION',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const mock of [
    vertexStream,
    vertexCreate,
    vertexCtor,
    anthropicStream,
    anthropicCreate,
    anthropicCtor,
  ])
    mock.mockReset();
  resetClientForTests();
  resetClientStateForTests();
  for (const k of ENV) saved[k] = process.env[k];
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  process.env.ANTHROPIC_VERTEX_PROJECT_ID = 'proj-a';
  process.env.CLOUD_ML_REGION = 'region-a';
});

afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

type Api = typeof vertex | typeof direct;
type Answer = Promise<{ usage: { unreported?: readonly string[] } }>;
const calls: [string, (api: Api, o: ChatOptions) => Answer][] = [
  ['chat', (api, o) => api.chat(o)],
  ['chatWithTools', (api, o) => api.chatWithTools({ ...o, tools: [TOOL] })],
  [
    'chatWithToolLoop',
    (api, o) => api.chatWithToolLoop({ ...o, tools: [TOOL], executor: async () => 'found' }),
  ],
];

describe('@verevoir/llm/vertex — unreported usage counts', () => {
  it.each(
    calls.flatMap(([name, call]) =>
      [true, false].map((stream) => ({ call: name, run: call, stream }))
    )
  )(
    '$call (stream: $stream) on /vertex lists the count its reply left out, as /anthropic does',
    async ({ run, stream }) => {
      if (stream) {
        vertexStream.mockReturnValue(streamOf(reply()));
        anthropicStream.mockReturnValue(streamOf(reply()));
      } else {
        vertexCreate.mockResolvedValue(reply());
        anthropicCreate.mockResolvedValue(reply());
      }

      const onVertex = await run(vertex, { ...BASE, stream });
      const onAnthropic = await run(direct, { ...BASE, stream });

      expect({
        vertex: onVertex.usage.unreported,
        anthropic: onAnthropic.usage.unreported,
      }).toEqual({
        vertex: ['cacheReadInputTokens'],
        anthropic: ['cacheReadInputTokens'],
      });
    }
  );
});
