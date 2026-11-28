/**
 * Every place an adapter answers a call, as one table for the tests that
 * drive every adapter through its exported calls (`span-usage.test.ts`,
 * `stop-kind.test.ts`). A test file using it mocks each SDK first:
 *
 *   vi.mock('@anthropic-ai/sdk', () => import('./test-support/anthropic-sdk.js'));
 *   vi.mock('@anthropic-ai/vertex-sdk', () => import('./test-support/anthropic-vertex-sdk.js'));
 *   vi.mock('openai', () => import('./test-support/openai-sdk.js'));
 *   vi.mock('@google/genai', () => import('./test-support/google-genai.js'));
 *   vi.mock('node:child_process', () => import('./test-support/claude-child.js'));
 *   vi.mock('./claude-cli/session.js', () => import('./test-support/claude-session.js'));
 *
 * A site's `answer` resets the fakes its adapter calls and scripts one reply
 * for each provider call the site makes; `invoke` makes the call, and rejects
 * with a message naming the site when a fake was called any other number of
 * times. The replies are built with the builders of each SDK's own fake.
 *
 * The build leaves this directory out (`tsconfig.build.json`), so nothing here
 * is published.
 */

import { anthropicStream, streamOf } from './anthropic-sdk.js';
import { vertexStream } from './anthropic-vertex-sdk.js';
import {
  chatCompletionsCreate,
  completion,
  response,
  responsesCreate,
  toolCall,
} from './openai-sdk.js';
import { generateContent, geminiReply } from './google-genai.js';
import { fakeClaudeChild, spawn } from './claude-child.js';
import { runSessionTurn } from './claude-session.js';
import * as anthropic from '../anthropic/index.js';
import * as vertex from '../vertex/index.js';
import * as claudeCli from '../claude-cli/index.js';
import * as deepseek from '../deepseek/index.js';
import * as openai from '../openai/index.js';
import * as google from '../google/index.js';
import * as samba from '../samba/index.js';
import * as mistral from '../mistral/index.js';
import * as vertexOpenAI from '../vertex-openai/index.js';
import type { Mock } from 'vitest';
import type { CredentialRoute, StopKind, TokenUsage, ToolDef } from '../index.js';

// ── The four usage counts, named apart from any provider ─────────────────

export type Count = 'input' | 'output' | 'cacheRead' | 'cacheWrite';
export type Counts = Partial<Record<Count, number>>;

/** Every count present, each a different number. */
export const FULL: Required<Counts> = { input: 100, output: 7, cacheRead: 40, cacheWrite: 30 };

/** An object of the keys whose value is defined. */
export function defined(entries: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entries).filter(([, v]) => v !== undefined));
}

/** How one provider's reply carries the counts, what the span should say of
 * them, and what the call returns. */
export interface Shape {
  /** The provider's usage object for these counts; a count left out is a
   * field left out. */
  wire: (c: Counts) => Record<string, unknown>;
  /** The counts this provider has a field for. */
  fields: readonly Count[];
  /** The span's four attributes: `undefined` is unset. */
  span: (c: Counts) => Record<Count, number | undefined>;
  /** The four counts the call returns: a count the provider did not give is
   * returned as 0. */
  returned: (
    c: Counts
  ) => Pick<
    TokenUsage,
    'inputTokens' | 'outputTokens' | 'cacheReadInputTokens' | 'cacheCreationInputTokens'
  >;
}

/** Anthropic's shape, shared by `/claude-cli`: `input_tokens` leaves cached
 * tokens out, so the span's input adds the cache counts to it. */
export const ANTHROPIC_SHAPE: Shape = {
  wire: (c) =>
    defined({
      input_tokens: c.input,
      output_tokens: c.output,
      cache_read_input_tokens: c.cacheRead,
      cache_creation_input_tokens: c.cacheWrite,
    }),
  fields: ['input', 'output', 'cacheRead', 'cacheWrite'],
  span: (c) => ({
    input: c.input === undefined ? undefined : c.input + (c.cacheRead ?? 0) + (c.cacheWrite ?? 0),
    output: c.output,
    cacheRead: c.cacheRead,
    cacheWrite: c.cacheWrite,
  }),
  returned: (c) => ({
    inputTokens: c.input ?? 0,
    outputTokens: c.output ?? 0,
    cacheReadInputTokens: c.cacheRead ?? 0,
    cacheCreationInputTokens: c.cacheWrite ?? 0,
  }),
};

/** A provider whose input count already holds the cached tokens and which
 * reports no cache write. */
function inclusiveShape(
  wire: Shape['wire'],
  returnedInput: (c: Counts) => number = (c) => c.input ?? 0
): Shape {
  return {
    wire,
    fields: ['input', 'output', 'cacheRead'],
    span: (c) => ({
      input: c.input,
      output: c.output,
      cacheRead: c.cacheRead,
      cacheWrite: undefined,
    }),
    returned: (c) => ({
      inputTokens: returnedInput(c),
      outputTokens: c.output ?? 0,
      cacheReadInputTokens: c.cacheRead ?? 0,
      cacheCreationInputTokens: 0,
    }),
  };
}

export const DEEPSEEK_SHAPE = inclusiveShape((c) =>
  defined({
    prompt_tokens: c.input,
    completion_tokens: c.output,
    prompt_cache_hit_tokens: c.cacheRead,
  })
);

export const OPENAI_SHAPE = inclusiveShape((c) =>
  defined({
    input_tokens: c.input,
    output_tokens: c.output,
    input_tokens_details: c.cacheRead === undefined ? undefined : { cached_tokens: c.cacheRead },
  })
);

export const GOOGLE_SHAPE = inclusiveShape((c) =>
  defined({
    promptTokenCount: c.input,
    candidatesTokenCount: c.output,
    cachedContentTokenCount: c.cacheRead,
  })
);

/** The OpenAI-compatible factory's: the returned input is `prompt_tokens`
 * less the cached tokens. */
export const COMPAT_SHAPE = inclusiveShape(
  (c) =>
    defined({
      prompt_tokens: c.input,
      completion_tokens: c.output,
      prompt_tokens_details: c.cacheRead === undefined ? undefined : { cached_tokens: c.cacheRead },
    }),
  (c) => Math.max(0, (c.input ?? 0) - (c.cacheRead ?? 0))
);

// ── How each adapter maps the provider's stop word ───────────────────────

/** One row of an adapter's map: the reply's word (and, on `/openai`,
 * `incomplete_details.reason`) and the kind it is. */
export interface StopRow {
  word: string;
  reason?: string;
  kind: StopKind;
}

const rows = (pairs: [string, StopKind][]): StopRow[] =>
  pairs.map(([word, kind]) => ({ word, kind }));

export const ANTHROPIC_STOPS = rows([
  ['end_turn', 'finished'],
  ['max_tokens', 'max_tokens'],
  ['tool_use', 'tool_use'],
  ['stop_sequence', 'stop_sequence'],
  ['refusal', 'refused'],
  ['pause_turn', 'other'],
]);

export const COMPAT_STOPS = rows([
  ['stop', 'finished'],
  ['length', 'max_tokens'],
  ['tool_calls', 'tool_use'],
  ['function_call', 'tool_use'],
  ['content_filter', 'refused'],
]);

export const GOOGLE_STOPS = rows([
  ['STOP', 'finished'],
  ['MAX_TOKENS', 'max_tokens'],
  ...(
    ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'] as const
  ).map((w): [string, StopKind] => [w, 'refused']),
  ...(
    [
      'LANGUAGE',
      'OTHER',
      'MALFORMED_FUNCTION_CALL',
      'UNEXPECTED_TOOL_CALL',
      'TOO_MANY_TOOL_CALLS',
      'FINISH_REASON_UNSPECIFIED',
    ] as const
  ).map((w): [string, StopKind] => [w, 'other']),
]);

export const OPENAI_STOPS: StopRow[] = [
  { word: 'completed', kind: 'finished' },
  { word: 'incomplete', reason: 'max_output_tokens', kind: 'max_tokens' },
  { word: 'incomplete', reason: 'content_filter', kind: 'refused' },
  { word: 'incomplete', kind: 'other' },
  { word: 'incomplete', reason: 'another', kind: 'other' },
  { word: 'failed', kind: 'other' },
  { word: 'cancelled', kind: 'other' },
  { word: 'in_progress', kind: 'other' },
  { word: 'queued', kind: 'other' },
];

// ── The replies each provider's fake answers with ────────────────────────

type Usage = Record<string, unknown> | undefined;

/** What one fake reply carries. A key left out takes the site's default:
 * every count of {@link FULL}, a text of `ok`, no tool call, and the word a
 * finished reply carries. `usage: undefined` is a reply with no usage object. */
export interface Reply {
  usage?: Usage;
  word?: string;
  /** `incomplete_details.reason`, on `/openai`. */
  reason?: string;
  text?: boolean;
  calls?: boolean;
}

const ID = { anthropic: 'msg_1', completion: 'chatcmpl-1', response: 'resp_1' } as const;
const CLI_SESSION_ID = 'session-1';
const CLI_TURN_UUID = 'turn-1';

function anthropicMessage(r: Reply) {
  return streamOf({
    id: ID.anthropic,
    model: 'answered-model',
    content: [
      ...(r.text === false ? [] : [{ type: 'text', text: 'ok' }]),
      ...(r.calls ? [{ type: 'tool_use', id: 't1', name: 'lookup', input: {} }] : []),
    ],
    stop_reason: 'word' in r ? r.word : 'end_turn',
    usage: r.usage,
  });
}

const completionReply = (r: Reply) =>
  completion({
    id: ID.completion,
    model: 'answered-model',
    content: r.text === false ? '' : 'ok',
    toolCalls: r.calls ? [toolCall('lookup', '{}', 't1')] : [],
    finishReason: 'word' in r ? r.word : 'stop',
    usage: r.usage,
  });

const responsesReply = (r: Reply) =>
  response({
    id: ID.response,
    model: 'answered-model',
    outputText: r.text === false ? '' : 'ok',
    status: 'word' in r ? r.word : 'completed',
    incompleteDetails: r.reason === undefined ? null : { reason: r.reason },
    usage: r.usage,
  });

const googleReply = (r: Reply) =>
  geminiReply({
    text: r.text === false ? '' : 'ok',
    finishReason: 'word' in r ? r.word : 'STOP',
    parts: [],
    functionCalls: r.calls ? [{ name: 'lookup', args: {} }] : undefined,
    usage: r.usage,
  });

/** The next `times` `claude` processes: `--version` answers with a version,
 * any other call with an init event and the result, then a clean exit. */
function cliProcesses(times: number, result: Record<string, unknown> | undefined) {
  claudeCli.resetClaudeCliVersionCacheForTests();
  spawn.mockReset();
  for (let i = 0; i < times; i++) spawn.mockImplementationOnce(cliProcess(result));
}

function cliProcess(result: Record<string, unknown> | undefined) {
  return (_cmd: string, args: string[]) => {
    const { child } = fakeClaudeChild();
    const out = args.includes('--version')
      ? '2.1.243 (Claude Code)\n'
      : [{ type: 'system', subtype: 'init', tools: [], mcp_servers: [] }, result]
          .map((e) => JSON.stringify(e) + '\n')
          .join('');
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from(out));
      child.emit('close', 0, null);
    });
    return child;
  };
}

const cliResult = (r: Reply) =>
  defined({
    type: 'result',
    result: 'ok',
    stop_reason: r.word,
    usage: r.usage,
    session_id: CLI_SESSION_ID,
  });

/** One held-session turn, as the session module hands it back. */
const sessionTurn = (r: Reply) => ({
  text: 'ok',
  stopReason: 'end_turn',
  stopKind: 'finished',
  usage: r.usage,
  modelUsage: undefined,
  toolUses: [],
  toolResults: [],
  permissionDenials: [],
  assistantEventCount: 1,
  uuid: CLI_TURN_UUID,
  sessionId: 'fake-session-id',
});

// ── Every place an adapter answers a call ────────────────────────────────

const TOOL: ToolDef = {
  name: 'lookup',
  description: 'look something up',
  input_schema: { type: 'object', properties: {} },
};
const BASE = { systemPrompt: 'sys', turns: [{ role: 'user' as const, content: 'q' }] };
const KEYED = { ...BASE, apiKey: 'k' };

type Call = 'chat' | 'chatWithTools' | 'chatWithToolLoop';

export interface CallResult {
  usage: TokenUsage;
  stopReason?: string;
  stopKind?: StopKind;
}

/**
 * One site. `site`, `adapter`, `call`, `answer` and `invoke` are read by both
 * suites. `span-usage.test.ts` alone reads `shape`, `spanProvider`,
 * `usageProvider`, `route`, `toleratesNoUsage`, `reasoningOnlyOutput`, `scope`
 * and `providerRequestId`; `stop-kind.test.ts` alone reads `stops`, `cutOff`,
 * `throwsEmpty` and `emptyMessage`. Every column is set on every site it
 * applies to; an optional column left unset is one the site has no value for.
 */
export interface Site {
  site: string;
  /** The subpath the adapter is imported from. */
  adapter: string;
  call: Call;
  shape: Shape;
  /** The span's `gen_ai.provider.name`. */
  spanProvider: string;
  /** The `provider` on the returned usage and on the model-span sink's span. */
  usageProvider: string;
  /** The `route` on the model-span sink's span. */
  route: CredentialRoute;
  /** Whether the call survives a reply with no usage object at all. The
   * Anthropic SDK declares `usage` on every message, and the adapter reads
   * it unguarded, so those sites are given an empty usage object instead. */
  toleratesNoUsage: boolean;
  /** The OpenAI-compatible factory's sites: the span's output count for a
   * reply whose only output count is a reasoning one; `null` where the
   * adapter counts no reasoning, so the span has none. */
  reasoningOnlyOutput?: number | null;
  /** The map from the reply's stop word to the result's `stopKind`, on the
   * sites whose result reads it from the reply. */
  stops?: readonly StopRow[];
  /** The reply whose kind is `max_tokens`: not `tool_use`, not the `other`
   * an error built without its second argument holds. */
  cutOff?: Reply;
  /** The message of the `EmptyResponseError` a reply with no text and the
   * {@link cutOff} word rejects with, on the sites that reject. */
  emptyMessage?: string;
  /** Set on the `chat` sites where a reply with no text rejects with an
   * `EmptyResponseError`. */
  throwsEmpty?: true;
  /** The model-span sink's `scope`. */
  scope: string;
  /** The returned usage's `providerRequestId`: the reply's id, unset where
   * the call returns none. A Gemini reply carries no id; the Anthropic and
   * factory `chatWithTools` return none; every tool loop but `/claude-cli`'s
   * returns the sum of its calls, which has none. */
  providerRequestId?: string;
  answer: (r: Reply) => void;
  invoke: () => Promise<CallResult>;
}

const withUsage = (shape: Shape, r: Reply): Reply => ({ usage: shape.wire(FULL), ...r });

/** Each fake a site's call reaches, and how many calls it answers. */
type Expected = readonly (readonly [Mock, number])[];

/** `call`, then a rejection naming `site` when any fake of `expected` was
 * called other than its number of times since the site's `answer`. */
function counted(site: string, expected: Expected, call: () => Promise<CallResult>) {
  return async (): Promise<CallResult> => {
    const settled = await call().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );
    const made = expected.map(([fake]) => fake.mock.calls.length);
    const wanted = expected.map(([, times]) => times);
    if (made.some((n, i) => n !== wanted[i])) {
      throw new Error(
        `${site}: the provider fakes were called ${made.join(' + ')} times; the site answers ${wanted.join(' + ')}`
      );
    }
    if (!settled.ok) throw settled.error;
    return settled.value;
  };
}

/** Reset `fake` and script `reply` as its one answer. */
function once(fake: Mock, reply: unknown, returns: 'value' | 'promise') {
  fake.mockReset();
  if (returns === 'value') fake.mockReturnValueOnce(reply);
  else fake.mockResolvedValueOnce(reply);
}

const ANTHROPIC_CUT_OFF: Reply = { word: 'max_tokens' };
const COMPAT_CUT_OFF: Reply = { word: 'length' };

export const SITES: Site[] = [
  ...(
    [
      [
        'anthropic',
        anthropicStream,
        anthropic,
        { ...BASE, apiKey: 'sk-test' },
        'anthropic',
        'api-key',
      ],
      ['vertex', vertexStream, vertex, BASE, 'gcp.vertex_ai', 'google-cloud'],
    ] as const
  ).flatMap(([name, stream, a, base, spanProvider, route]): Site[] => {
    const common = {
      adapter: `/${name}`,
      shape: ANTHROPIC_SHAPE,
      spanProvider,
      usageProvider: name,
      route,
      toleratesNoUsage: false,
      answer: (r: Reply) => once(stream, anthropicMessage(withUsage(ANTHROPIC_SHAPE, r)), 'value'),
    };
    const one: Expected = [[stream, 1]];
    return [
      {
        ...common,
        site: `${name}.chat`,
        call: 'chat',
        stops: ANTHROPIC_STOPS,
        cutOff: ANTHROPIC_CUT_OFF,
        throwsEmpty: true,
        emptyMessage: `${name}.chat: response had no text content (stop_reason=max_tokens)`,
        scope: `${name}.chat`,
        providerRequestId: ID.anthropic,
        invoke: counted(`${name}.chat`, one, () => a.chat(base)),
      },
      {
        ...common,
        site: `${name}.chatWithTools`,
        call: 'chatWithTools',
        cutOff: ANTHROPIC_CUT_OFF,
        scope: `${name}.chatWithTools`,
        invoke: counted(`${name}.chatWithTools`, one, () =>
          a.chatWithTools({ ...base, tools: [TOOL] })
        ),
      },
      {
        ...common,
        site: `${name}.chatWithToolLoop`,
        call: 'chatWithToolLoop',
        scope: `${name}.chatWithToolLoop`,
        invoke: counted(`${name}.chatWithToolLoop`, one, () =>
          a.chatWithToolLoop({ ...base, tools: [TOOL], executor: async () => 'x' })
        ),
      },
    ];
  }),
  ...(() => {
    const common = {
      adapter: '/claude-cli',
      shape: ANTHROPIC_SHAPE,
      spanProvider: 'anthropic',
      usageProvider: 'claude-cli',
      route: 'subscription-oauth',
      toleratesNoUsage: true,
    } as const;
    // A held session spawns `claude --version` alone; its turn is the session module's.
    const held = (r: Reply) => {
      cliProcesses(1, undefined);
      once(runSessionTurn, sessionTurn(withUsage(ANTHROPIC_SHAPE, r)), 'promise');
    };
    const heldCalls: Expected = [
      [spawn, 1],
      [runSessionTurn, 1],
    ];
    return [
      {
        ...common,
        site: 'claude-cli.chat (one-shot)',
        call: 'chat',
        stops: ANTHROPIC_STOPS,
        scope: 'claudeCli.chat',
        providerRequestId: CLI_SESSION_ID,
        // The `claude -p` process, and the `claude --version` one.
        answer: (r: Reply) => cliProcesses(2, cliResult(withUsage(ANTHROPIC_SHAPE, r))),
        invoke: counted('claude-cli.chat (one-shot)', [[spawn, 2]], () => claudeCli.chat(BASE)),
      },
      {
        ...common,
        site: 'claude-cli.chat (held session)',
        call: 'chat',
        scope: 'claudeCli.chat',
        providerRequestId: CLI_TURN_UUID,
        answer: held,
        invoke: counted('claude-cli.chat (held session)', heldCalls, () =>
          claudeCli.chat({ ...BASE, session: { id: 'fake-session-id' } as never })
        ),
      },
      {
        ...common,
        site: 'claude-cli.chatWithToolLoop',
        call: 'chatWithToolLoop',
        scope: 'claudeCli.chatWithToolLoop',
        providerRequestId: CLI_TURN_UUID,
        answer: held,
        invoke: counted('claude-cli.chatWithToolLoop', heldCalls, () =>
          claudeCli.chatWithToolLoop({ ...BASE, tools: [TOOL], executor: async () => 'x' })
        ),
      },
    ] satisfies Site[];
  })(),
  {
    site: 'deepseek.chat',
    adapter: '/deepseek',
    call: 'chat',
    shape: DEEPSEEK_SHAPE,
    spanProvider: 'deepseek',
    usageProvider: 'deepseek',
    route: 'api-key',
    toleratesNoUsage: true,
    stops: COMPAT_STOPS,
    cutOff: COMPAT_CUT_OFF,
    throwsEmpty: true,
    emptyMessage: 'deepseek.chat: response had no text content (finishReason=length)',
    scope: 'deepseek.chat',
    providerRequestId: ID.completion,
    answer: (r) =>
      once(chatCompletionsCreate, completionReply(withUsage(DEEPSEEK_SHAPE, r)), 'promise'),
    invoke: counted('deepseek.chat', [[chatCompletionsCreate, 1]], () => deepseek.chat(KEYED)),
  },
  {
    site: 'openai.chat',
    adapter: '/openai',
    call: 'chat',
    shape: OPENAI_SHAPE,
    spanProvider: 'openai',
    usageProvider: 'openai',
    route: 'api-key',
    toleratesNoUsage: true,
    stops: OPENAI_STOPS,
    cutOff: { word: 'incomplete', reason: 'max_output_tokens' },
    throwsEmpty: true,
    emptyMessage: 'openai.chat: response had no text content (status=incomplete)',
    scope: 'openai.chat',
    providerRequestId: ID.response,
    answer: (r) => once(responsesCreate, responsesReply(withUsage(OPENAI_SHAPE, r)), 'promise'),
    invoke: counted('openai.chat', [[responsesCreate, 1]], () => openai.chat(KEYED)),
  },
  ...(() => {
    const common = {
      adapter: '/google',
      shape: GOOGLE_SHAPE,
      spanProvider: 'gcp.gemini',
      usageProvider: 'google',
      route: 'api-key',
      toleratesNoUsage: true,
      answer: (r: Reply) =>
        once(generateContent, googleReply(withUsage(GOOGLE_SHAPE, r)), 'promise'),
    } as const;
    const one: Expected = [[generateContent, 1]];
    return [
      {
        ...common,
        site: 'google.chat',
        call: 'chat',
        stops: GOOGLE_STOPS,
        cutOff: { word: 'MAX_TOKENS' },
        throwsEmpty: true,
        emptyMessage: 'google.chat: response had no text content (finish_reason=MAX_TOKENS)',
        scope: 'google.chat',
        invoke: counted('google.chat', one, () => google.chat(KEYED)),
      },
      {
        ...common,
        site: 'google.chatWithTools',
        call: 'chatWithTools',
        cutOff: { word: 'MAX_TOKENS' },
        scope: 'google.chatWithTools',
        invoke: counted('google.chatWithTools', one, () =>
          google.chatWithTools({ ...KEYED, tools: [TOOL] })
        ),
      },
      {
        ...common,
        site: 'google.chatWithToolLoop',
        call: 'chatWithToolLoop',
        scope: 'google.chatWithToolLoop',
        invoke: counted('google.chatWithToolLoop', one, () =>
          google.chatWithToolLoop({ ...KEYED, tools: [TOOL], executor: async () => 'x' })
        ),
      },
    ] satisfies Site[];
  })(),
  ...(
    [
      // `/vertex-openai` adds reasoning tokens that `total_tokens` shows
      // outside `completion_tokens`; the others count `completion_tokens` alone.
      ['samba', samba, KEYED, null, 'samba', 'api-key'],
      ['mistral', mistral, KEYED, null, 'mistral', 'api-key'],
      [
        'vertex-openai',
        vertexOpenAI,
        { ...BASE, model: 'google/gemini-3.5-flash' },
        9,
        'gcp.vertex_ai',
        'google-cloud',
      ],
    ] as const
  ).flatMap(([name, a, base, reasoningOnlyOutput, spanProvider, route]): Site[] => {
    const common = {
      adapter: `/${name}`,
      shape: COMPAT_SHAPE,
      spanProvider,
      usageProvider: name,
      route,
      toleratesNoUsage: true,
      reasoningOnlyOutput,
      answer: (r: Reply) =>
        once(chatCompletionsCreate, completionReply(withUsage(COMPAT_SHAPE, r)), 'promise'),
    };
    const one: Expected = [[chatCompletionsCreate, 1]];
    return [
      {
        ...common,
        site: `${name}.chat`,
        call: 'chat',
        stops: COMPAT_STOPS,
        cutOff: COMPAT_CUT_OFF,
        throwsEmpty: true,
        emptyMessage: `${name}.chat: response had no text content (finishReason=length)`,
        scope: `${name}.chat`,
        providerRequestId: ID.completion,
        invoke: counted(`${name}.chat`, one, () => a.chat(base)),
      },
      {
        ...common,
        site: `${name}.chatWithTools`,
        call: 'chatWithTools',
        cutOff: COMPAT_CUT_OFF,
        scope: `${name}.chatWithTools`,
        invoke: counted(`${name}.chatWithTools`, one, () =>
          a.chatWithTools({ ...base, tools: [TOOL] })
        ),
      },
      {
        ...common,
        site: `${name}.chatWithToolLoop`,
        call: 'chatWithToolLoop',
        scope: `${name}.chatWithToolLoop`,
        invoke: counted(`${name}.chatWithToolLoop`, one, () =>
          a.chatWithToolLoop({ ...base, tools: [TOOL], executor: async () => 'x' })
        ),
      },
    ];
  }),
];

/** The site named `name`. */
export function siteNamed(name: string): Site {
  const found = SITES.find((s) => s.site === name);
  if (!found) throw new Error(`no site named ${name}`);
  return found;
}
