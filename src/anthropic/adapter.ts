/**
 * The Anthropic Messages implementation, shared by every route that speaks it:
 * request building, cache breakpoints, sending a request streamed or whole,
 * usage accounting and the tool loop, with every request made under the library's one retry policy
 * (`../retry-policy.ts`). INTERNAL — not in the package `exports` map. A public subpath
 * supplies an {@link AnthropicTransport} (which client serves a call, and what
 * the call is reported as) and exports the three calls bound to it:
 * `./index.ts` for the direct API, `../vertex/index.ts` for Vertex AI.
 *
 * Nothing here constructs a client or reads a credential, and nothing here
 * knows how a route authenticated: whatever a route adds to a request because
 * of its credential comes from its transport. The SDK is imported for its types
 * only, and no route's client module is imported at all.
 */

import type Anthropic from '@anthropic-ai/sdk';
import { fireUsageHook } from '../audit-hook.js';
import { type GenAISpanOutcome, spanInputTokensWithCache, withGenAISpan } from '../otel.js';
import { CATALOG } from './catalog.js';
import {
  type ChatOptions,
  type ChatReply,
  type ChatRetryInfo,
  type ChatWithToolLoopOptions,
  type ChatWithToolLoopResult,
  type ChatWithToolsOptions,
  type ChatWithToolsResult,
  type ContentBlock,
  type CredentialRoute,
  type ModelClass,
  type ProgressInfo,
  type ToolDef,
  type ToolUse,
  type TokenUsage,
  type UsageCountName,
  type Turn,
  EmptyResponseError,
} from '../index.js';
import { callWithRetries, throwIfAborted, validateMaxRetries } from '../retry-policy.js';
import { anthropicStopKind } from './stop-kind.js';

/**
 * Concrete model id per {@link ModelClass}, derived from {@link CATALOG} — the
 * only place a call site needs. Upgrades happen in the catalog, not here.
 */
export const models: Readonly<Record<ModelClass, string>> = Object.fromEntries(
  CATALOG.filter((e) => e.modelClass).map((e) => [e.modelClass, e.currentId])
) as Record<ModelClass, string>;

// ────────────────────────────────────────────────────────────────────
// Transport — the one thing that differs between routes
// ────────────────────────────────────────────────────────────────────

/** The part of an SDK client this implementation drives. */
export type MessagesClient = { messages: Pick<Anthropic['messages'], 'stream' | 'create'> };

/** A text block in a request's `system` array. */
export type SystemTextBlock = { type: 'text'; text: string };

/** The client for one call, and what the call is reported as. */
export interface ResolvedClient {
  client: MessagesClient;
  /** The credential mechanism, reported as {@link TokenUsage.route}. */
  route: CredentialRoute;
}

/** How one route reaches the Messages API. */
export interface AnthropicTransport {
  /** Reported as {@link TokenUsage.provider}. */
  provider: string;
  /** The model span's `gen_ai.provider.name`: a `GEN_AI_PROVIDER_*` value
   * from `../otel.js`. */
  spanProvider: string;
  /** The SDK's default request timeout in milliseconds: `DEFAULT_TIMEOUT` of
   * the class the route's client is built from. A whole request is given it
   * when the call gives no `wholeRequestTimeoutMs`. */
  sdkDefaultTimeoutMs: number;
  /** The client for a call. Throws a plain error when the route is not
   * configured — before any request is built or sent. */
  resolveClient(perCallApiKey: string | null): ResolvedClient;
  /** The system blocks a request made on `resolved` must carry ahead of the
   * caller's system prompt, because of how that client authenticates. Asked
   * each time a request is built. A transport without one adds none. */
  systemPrefix?(resolved: ResolvedClient): readonly SystemTextBlock[];
  /** Asked once, when a call has failed for good. Returning true means the
   * transport has switched credential, and the call is made once more with a
   * freshly resolved client. A transport without one never re-resolves. */
  switchCredentialAfter?(
    failed: ResolvedClient,
    perCallApiKey: string | null,
    err: unknown
  ): boolean;
}

// ────────────────────────────────────────────────────────────────────
// Internal
// ────────────────────────────────────────────────────────────────────

/** The provider's name in the reason `onRetry` is given, on every route. */
const RETRY_LABEL = 'Anthropic';

/**
 * Run one model call on the transport's client, under the library's one retry
 * policy (`../retry-policy.ts`): the clients are built with the SDK's own
 * retries off, and nothing here retries or waits besides. `options.abortSignal`
 * is handed to the policy so that an abort ends a wait and no further request
 * is made, and to a whole request so that an abort ends it in flight. A request
 * is one whole stream, or one whole response when `options.stream` is `false`,
 * and its result is read only from a request that completed
 * ({@link sendRequest}), so a request that fails part-way contributes nothing
 * to the answer of the retry. A `stream` that is not a boolean, and a
 * `wholeRequestTimeoutMs` that a whole request would be given and that
 * {@link checkWholeRequestTimeout} refuses, are refused here, before a client
 * is resolved or a request sent. A stream is not given the timeout, so its
 * value is not read.
 *
 * When the call fails for good and the caller's signal is not aborted, a
 * transport that has a second credential to move to
 * ({@link AnthropicTransport.switchCredentialAfter} — the direct route's
 * OAuth→API-key fallback, in `./index.ts`) is asked once whether to switch; if
 * it does, the call is made once more. Once the signal is aborted the
 * transport is not asked: the call rejects with the error that ended it, the
 * signal's reason or what the request failed with, whatever its text.
 * `makeRequest(systemPrefix)`
 * rebuilds the payload for the client actually used, with the system blocks the
 * transport asks for on that client ({@link AnthropicTransport.systemPrefix}),
 * so the second request is correctly shaped — not the first one replayed
 * against another credential.
 */
async function modelCall(
  transport: AnthropicTransport,
  options: ChatOptions,
  makeRequest: (systemPrefix: readonly SystemTextBlock[]) => Record<string, unknown>
): Promise<CallResult & { route: CredentialRoute }> {
  checkStream(options.stream);
  if (options.stream === false) checkWholeRequestTimeout(options.wholeRequestTimeoutMs);
  const perCallApiKey = options.apiKey ?? null;
  const prefixFor = (resolved: ResolvedClient) => transport.systemPrefix?.(resolved) ?? [];
  const attempt = async (resolved: ResolvedClient) => {
    const result = await callWithRetries(
      () => sendRequest(transport, resolved.client, makeRequest(prefixFor(resolved)), options),
      RETRY_LABEL,
      options.onRetry,
      options.abortSignal,
      options.maxRetries
    );
    return { ...result, route: resolved.route };
  };
  const first = transport.resolveClient(perCallApiKey);
  try {
    return await attempt(first);
  } catch (err) {
    if (options.abortSignal?.aborted) throw err;
    if (!transport.switchCredentialAfter?.(first, perCallApiKey, err)) throw err;
    return attempt(transport.resolveClient(perCallApiKey));
  }
}

// 16384 is the next escalation after 8192 hit the cap on a real
// large-synthesis output. Anthropic Opus 4.7 supports 16k output
// tokens; raising the cap doesn't increase cost unless the response
// actually grows. This is the DEFAULT, not a ceiling on what a caller
// can ask for — a caller with its own evidence of needing more (e.g.
// aigency-governance's review panel, raised to 65536 after this exact
// default truncated four of five lenses on one real diff) can override
// it per call via ChatOptions.maxTokens, rather than every caller
// silently inheriting whatever number lives here.
const MAX_TOKENS = 16384;

// The `report_progress` tool, auto-injected when the caller provides
// `onProgress`. Description deliberately discourages over-use — the
// cost of too many narrations is chat noise, the cost of too few is
// silence.
const REPORT_PROGRESS_TOOL: ToolDef = {
  name: 'report_progress',
  description:
    'Report progress on a long-running task. Call 2-4 times during the work to keep the customer informed. percent should be 5-90 (not 0 or 100; the system handles those boundaries). message should be a short customer-facing status. Do NOT call on quick tasks or for final outputs — only mid-flight on substantive generation.',
  input_schema: {
    type: 'object',
    properties: {
      percent: {
        type: 'number',
        description: 'Progress percentage in the range 5-90.',
      },
      message: {
        type: 'string',
        description: 'Short customer-facing status message.',
      },
    },
    required: ['percent', 'message'],
  },
};

/** The `cache_control` value carried by every breakpoint in one request. */
type CacheControl = { type: 'ephemeral' };

/**
 * The provider's limit on `cache_control` breakpoints in one request, as
 * stated in Anthropic's prompt-caching documentation. Set too high, a request
 * over the real limit is sent and the provider refuses it; set too low, valid
 * requests are refused here before they are sent. Change it only when the
 * provider's limit changes.
 */
const MAX_CACHE_BREAKPOINTS = 4;

/**
 * The breakpoint value for a call's {@link ChatOptions.cache} setting, or
 * `undefined` when the request carries no breakpoint at all.
 *
 * - `'none'` — no breakpoint: the request writes nothing to the cache.
 * - `'default'` / `'prefix'` / absent — a breakpoint with no lifetime field,
 *   which the provider reads as its default five-minute lifetime: long enough
 *   to span a tool loop's burst of correlated calls.
 *
 * Anything else (a value outside the type, from an untyped caller) is
 * treated as `'default'`. One value serves every breakpoint in a request.
 * Where the breakpoints go is {@link buildRequest}'s business: `'prefix'`
 * differs from `'default'` only in stopping the adapter's own mark on the
 * conversation; a caller's {@link Turn.cacheMark} is kept under it.
 */
function cacheControlFor(cache: ChatOptions['cache']): CacheControl | undefined {
  return cache === 'none' ? undefined : { type: 'ephemeral' };
}

type WireMessage = { role: string; content: unknown };

/**
 * Attach a cache_control breakpoint to the last content block of the
 * last message, converting string content to a single text block so
 * the marker has somewhere to live.
 *
 * This is the conversation-prefix half of prompt caching, used by the
 * tool loop: each iteration re-sends a growing message history, so a
 * breakpoint at the end lets the *next* iteration read the prior
 * prefix from cache (~0.1× input cost) instead of reprocessing it at
 * full price. The system prompt's breakpoint, when a prompt is sent, caches tools + system;
 * this caches the conversation that follows.
 *
 * Used by the tool loop and by `chat`'s progress continuation, never by
 * `chatWithTools`: in a single-shot call the last block is the varying
 * current question, so a breakpoint on it would only write a cache entry
 * that never gets read. It is also skipped when the caller marked any turn
 * with {@link Turn.cacheMark}: the caller has then chosen the breakpoints.
 */
function withConversationCacheBreakpoint(
  messages: WireMessage[],
  cacheControl: CacheControl
): WireMessage[] {
  if (messages.length === 0) return messages;
  const out = messages.slice();
  out[out.length - 1] = withLastBlockMarked(out[out.length - 1], cacheControl);
  return out;
}

/**
 * A copy of `message` whose last content block carries `cacheControl`.
 * String content becomes one text block (an empty string included); an
 * array is copied with its last block marked; an empty array has no block
 * to mark and is returned as it is. The input is never mutated.
 */
function withLastBlockMarked(message: WireMessage, cacheControl: CacheControl): WireMessage {
  if (typeof message.content === 'string') {
    return {
      ...message,
      content: [{ type: 'text', text: message.content, cache_control: cacheControl }],
    };
  }
  if (Array.isArray(message.content) && message.content.length > 0) {
    const blocks = message.content;
    return {
      ...message,
      content: blocks.map((block, i) =>
        i === blocks.length - 1 ? { ...(block as object), cache_control: cacheControl } : block
      ),
    };
  }
  return message;
}

/** Whether the caller marked `turn` with {@link Turn.cacheMark}. */
const isCallerMarked = (turn: Turn): boolean => turn.cacheMark === true;

/**
 * Refuse, before anything is sent, a request that would carry more than
 * {@link MAX_CACHE_BREAKPOINTS} breakpoints. It counts the system prompt's
 * breakpoint only when a prompt block is sent (any prompt that is not the
 * empty string), plus one per caller-marked turn that has a block to mark.
 * It does nothing when no turn is marked or when `cache` is `'none'` (that
 * request carries no marks). The adapter adds no mark of its own to a marked
 * request, and turns it appends later carry none, so later requests never
 * exceed this count. Transport-supplied system prefix blocks are taken to
 * carry no breakpoint.
 */
function throwIfTooManyCacheBreakpoints(
  systemPrompt: string,
  turns: readonly Turn[],
  cache: ChatOptions['cache']
): void {
  if (cache === 'none' || !turns.some(isCallerMarked)) return;
  const hasBlock = (t: Turn) =>
    typeof t.content === 'string' || (Array.isArray(t.content) && t.content.length > 0);
  const count =
    (systemPrompt === '' ? 0 : 1) + turns.filter((t) => isCallerMarked(t) && hasBlock(t)).length;
  if (count > MAX_CACHE_BREAKPOINTS) {
    throw new Error(
      `Turn.cacheMark: this request would carry ${count} cache breakpoints (system prompt and marked turns); the provider allows at most ${MAX_CACHE_BREAKPOINTS}`
    );
  }
}

function buildRequest({
  modelClass,
  systemPrompt,
  turns,
  tools,
  cacheConversation = false,
  cache,
  systemPrefix = [],
  model,
  maxTokens,
}: {
  modelClass: ModelClass;
  /** Sent as the prompt block, never trimmed. Only the empty string sends no
   * prompt block: with no `systemPrefix` either, the request has no `system`
   * member, and no breakpoint is placed on the prompt. */
  systemPrompt: string;
  turns: Turn[];
  tools?: ToolDef[];
  /** When true, place a cache_control breakpoint on the last message
   * block so a re-sent growing prefix (the tool loop) hits cache.
   * Default false — single-shot calls only benefit from the system /
   * tools breakpoint below. Ignored when any turn has
   * {@link Turn.cacheMark} true: the caller's marks stand alone. */
  cacheConversation?: boolean;
  /** Whether the request carries cache breakpoints — see
   * {@link ChatOptions.cache} and {@link cacheControlFor}.
   * `'none'` wins over everything: no breakpoint is placed anywhere,
   * the caller's {@link Turn.cacheMark} included. `'prefix'` wins over
   * `cacheConversation`: a non-empty system prompt keeps its breakpoint and the
   * adapter places none on the conversation, but a caller's mark is kept. */
  cache?: ChatOptions['cache'];
  /** System blocks sent ahead of the prompt block, as the transport supplied
   * them — see {@link AnthropicTransport.systemPrefix}. Default none. */
  systemPrefix?: readonly SystemTextBlock[];
  /** Exact model id to send, overriding the catalog's `models[modelClass]`
   * resolution — see {@link ChatOptions.model}'s own doc comment for why
   * this exists and when to reach for it. `undefined` uses the catalog. */
  model?: string;
  /** Overrides {@link MAX_TOKENS} for this call — see
   * {@link ChatOptions.maxTokens}. `undefined` uses the adapter default. */
  maxTokens?: number;
}): Record<string, unknown> {
  // Render order is tools → system → messages, so the breakpoint on
  // the prompt block caches the tools + system prefix together — no
  // separate tool breakpoint needed.
  const cacheControl = cacheControlFor(cache);
  const messages: WireMessage[] = turns.map((t) => {
    const message: WireMessage = { role: t.role, content: t.content };
    if (cacheControl && isCallerMarked(t)) return withLastBlockMarked(message, cacheControl);
    return message;
  });
  const callerMarked = turns.some(isCallerMarked);
  // Transport-supplied blocks lead the system array, unmarked; the
  // breakpoint sits on the prompt block, so the prefix and prompt cache together.
  const system: object[] = [...systemPrefix];
  if (systemPrompt !== '') {
    system.push(
      cacheControl
        ? { type: 'text' as const, text: systemPrompt, cache_control: cacheControl }
        : { type: 'text' as const, text: systemPrompt }
    );
  }
  const base: Record<string, unknown> = {
    model: model ?? models[modelClass],
    max_tokens: maxTokens ?? MAX_TOKENS,
    // Key order is the wire order: `system` stays ahead of `messages`.
    ...(system.length > 0 ? { system } : {}),
    messages:
      cacheConversation && cacheControl && cache !== 'prefix' && !callerMarked
        ? withConversationCacheBreakpoint(messages, cacheControl)
        : messages,
  };
  if (tools && tools.length > 0) {
    base.tools = tools;
  }
  return base;
}

interface CallResult {
  text: string;
  toolUses: ToolUse[];
  /** report_progress tool calls in this turn (kept separate from
   * `toolUses`, which is caller-executable tools only). Lets `chat`
   * acknowledge a progress-only turn and continue to the real answer
   * instead of failing with "no text content". */
  progressToolUses: { id: string; input: Record<string, unknown> }[];
  rawUsage: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens: number;
    cacheReadInputTokens: number;
    /** The extended-cache-TTL split, when Anthropic's beta reports it —
     * see {@link TokenUsage.cacheCreationEphemeral5mInputTokens}. */
    cacheCreationEphemeral5mInputTokens?: number;
    cacheCreationEphemeral1hInputTokens?: number;
    /** The counts the reply did not carry — see {@link TokenUsage.unreported}. */
    unreported?: readonly UsageCountName[];
  };
  stopReason: string;
  /** The message id (`msg_...`). */
  responseId?: string;
  /** The response's `request-id` header, or the message id when the SDK gives
   * no header — see {@link TokenUsage.providerRequestId}. */
  providerRequestId?: string;
}

/** The extended-cache-TTL breakdown Anthropic's beta usage shape carries as
 * `usage.cache_creation.{ephemeral_5m,ephemeral_1h}_input_tokens`. Not on
 * every SDK type version, hence the cast at the one call site that reads it. */
interface CacheCreationBreakdown {
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
}

/** Throw a plain error, naming the option, unless `stream` is absent or a
 * boolean. */
function checkStream(stream: unknown): void {
  if (stream === undefined || typeof stream === 'boolean') return;
  throw new Error(`ChatOptions.stream must be a boolean; got ${String(stream)}`);
}

/** The longest timeout a whole request accepts: the largest delay a Node timer
 * holds, 2^31 − 1 ms (about 24.8 days). Node runs a timer given more after
 * 1 ms, and the SDK times a request with one (its `client.ts`):
 *   const timeout = setTimeout(abort, ms);
 */
export const MAX_WHOLE_REQUEST_TIMEOUT_MS = 2_147_483_647;

/** Throw a plain error, naming the option, unless `timeoutMs` is absent or a
 * whole number of milliseconds from 1 to {@link MAX_WHOLE_REQUEST_TIMEOUT_MS}. */
function checkWholeRequestTimeout(timeoutMs: number | undefined): void {
  if (timeoutMs === undefined) return;
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_WHOLE_REQUEST_TIMEOUT_MS
  ) {
    throw new Error(
      `ChatOptions.wholeRequestTimeoutMs must be a whole number of milliseconds from 1 to ${MAX_WHOLE_REQUEST_TIMEOUT_MS}; got ${String(timeoutMs)}`
    );
  }
}

/** Hand `block` to `onProgress` when it is a `report_progress` call, without
 * waiting on the callback; what the callback throws is logged. */
function reportProgress(
  onProgress: (info: ProgressInfo) => Promise<void>,
  block: { type: string; name?: string; input?: unknown }
): void {
  if (block.type !== 'tool_use' || block.name !== 'report_progress') return;
  const input = (block.input ?? {}) as { percent?: number; message?: string };
  const info: ProgressInfo = {
    percent: typeof input.percent === 'number' ? input.percent : 50,
    message: typeof input.message === 'string' ? input.message : '…',
  };
  void (async () => {
    try {
      await onProgress(info);
    } catch (err) {
      console.warn('reportProgress: onProgress callback threw', err);
    }
  })();
}

/**
 * Send one request inside the model span, and read its reply with
 * {@link readMessage}. Streamed by default; with `options.stream === false`
 * sent by `messages.create` as one whole response, given
 * `options.wholeRequestTimeoutMs`, else the SDK's default request timeout, and
 * the caller's abort signal. On a stream `onProgress` is told of each
 * `report_progress` call as it completes; on a whole response, of each one the
 * response holds, once it has arrived. A stream is given neither the timeout
 * nor the signal.
 *
 * A whole request is always given a timeout because of how the SDK's
 * `messages.create` (`resources/messages/messages.ts`, in the `@anthropic-ai/sdk`
 * 1.8.0 that `package-lock.json` installs) chooses one. It reads the call's own `timeout` option first, and
 * computes one, refusing a request whose `max_tokens` it expects to take
 * longer than ten minutes, only when it has none:
 *
 *   let timeout = options?.timeout ?? ((this._client as any)._options.timeout as number | null);
 *   if (!body.stream && timeout == null) {
 *     const maxNonstreamingTokens = MODEL_NONSTREAMING_TOKENS[body.model] ?? undefined;
 *
 * So the SDK's refusal of a long unstreamed request does not happen, on both
 * routes: `AnthropicVertex` (`client.ts` of the locked `@anthropic-ai/vertex-sdk` 1.1.3)
 * builds its `messages` from the same class:
 *
 *   const resource = new Resources.Messages(client);
 *
 * `src/anthropic-sdk-whole-request.test.ts` holds this of the real clients.
 */
async function sendRequest(
  transport: AnthropicTransport,
  client: MessagesClient,
  request: Record<string, unknown>,
  options: Pick<ChatOptions, 'onProgress' | 'stream' | 'wholeRequestTimeoutMs' | 'abortSignal'>
): Promise<CallResult> {
  const { onProgress } = options;
  const requestModel = typeof request.model === 'string' ? request.model : 'unknown';
  return withGenAISpan({ provider: transport.spanProvider, requestModel }, async () => {
    if (options.stream === false) {
      const signal = options.abortSignal;
      // Always a timeout, so the SDK does not refuse the request as long: see the doc comment.
      const timeout = options.wholeRequestTimeoutMs ?? transport.sdkDefaultTimeoutMs;
      let message: Anthropic.Message & { _request_id?: string | null };
      try {
        message = await client.messages.create(
          request as unknown as Anthropic.MessageCreateParamsNonStreaming,
          { timeout, ...(signal && { signal }) }
        );
      } catch (err) {
        throwIfAborted(signal);
        throw err;
      }
      if (onProgress) for (const block of message.content) reportProgress(onProgress, block);
      return readMessage(message, message._request_id);
    }
    // The cast goes through `unknown` because the SDK's MessageStreamParams
    // is a structural shape we can't match without pinning to its full
    // generic. `buildRequest` is the source of truth for valid payloads.
    const stream = client.messages.stream(
      request as unknown as Parameters<typeof client.messages.stream>[0]
    );
    if (onProgress) stream.on('contentBlock', (block) => reportProgress(onProgress, block));
    const final = await stream.finalMessage();
    return readMessage(final, stream.request_id);
  });
}

/** Each {@link UsageCountName} with the provider usage field that carries it,
 * in declared order — the one place the order of `unreported` lives. The
 * type check fails if a name is missing here. */
const USAGE_COUNT_FIELDS = [
  ['inputTokens', 'input_tokens'],
  ['outputTokens', 'output_tokens'],
  ['cacheCreationInputTokens', 'cache_creation_input_tokens'],
  ['cacheReadInputTokens', 'cache_read_input_tokens'],
] as const satisfies readonly (readonly [UsageCountName, string])[];

/** Compile-time check that the table names every {@link UsageCountName}. */
type MissingUsageCountNames = Exclude<UsageCountName, (typeof USAGE_COUNT_FIELDS)[number][0]>;
const usageCountTableIsComplete: [MissingUsageCountNames] extends [never] ? true : false = true;
void usageCountTableIsComplete;

/** The result of one reply and the span's outcome for it, read the same way
 * whether the reply was streamed or sent whole. `requestId` is the response's
 * `request-id` header as the SDK gives it: `_request_id` on an awaited
 * `messages.create`, `request_id` on a stream. */
function readMessage(
  final: Anthropic.Message,
  requestId: string | null | undefined
): { result: CallResult; outcome: GenAISpanOutcome } {
  const texts: string[] = [];
  const toolUses: ToolUse[] = [];
  const progressToolUses: { id: string; input: Record<string, unknown> }[] = [];
  for (const block of final.content) {
    if (block.type === 'text') {
      texts.push(block.text);
    } else if (block.type === 'tool_use' && block.name === 'report_progress') {
      progressToolUses.push({
        id: block.id,
        input: (block.input ?? {}) as Record<string, unknown>,
      });
    } else if (block.type === 'tool_use') {
      toolUses.push({
        id: block.id,
        name: block.name,
        input: (block.input ?? {}) as Record<string, unknown>,
      });
    }
  }

  // A count the provider left out (missing or null) is 0 in the number
  // fields and named in `unreported`; a reported 0 is not named.
  const u = final.usage;
  const unreported = USAGE_COUNT_FIELDS.filter(([, field]) => u[field] == null).map(
    ([name]) => name
  );
  const cacheCreation = (u as unknown as { cache_creation?: CacheCreationBreakdown })
    .cache_creation;
  const result: CallResult = {
    text: texts.join('\n'),
    toolUses,
    progressToolUses,
    rawUsage: {
      inputTokens: u.input_tokens ?? 0,
      outputTokens: u.output_tokens ?? 0,
      cacheCreationInputTokens: u.cache_creation_input_tokens ?? 0,
      cacheReadInputTokens: u.cache_read_input_tokens ?? 0,
      cacheCreationEphemeral5mInputTokens: cacheCreation?.ephemeral_5m_input_tokens,
      cacheCreationEphemeral1hInputTokens: cacheCreation?.ephemeral_1h_input_tokens,
      ...(unreported.length > 0 ? { unreported } : {}),
    },
    stopReason: final.stop_reason ?? '',
    responseId: final.id,
    providerRequestId: requestId ?? final.id,
  };

  return {
    result,
    outcome: {
      responseModel: final.model,
      responseId: final.id,
      providerRequestId: result.providerRequestId,
      // Every input token, cached ones included: see spanInputTokensWithCache.
      inputTokens: spanInputTokensWithCache(
        u.input_tokens,
        u.cache_read_input_tokens,
        u.cache_creation_input_tokens
      ),
      // The provider's own values, not `rawUsage`'s zero-filled ones (src/otel.ts's header).
      outputTokens: u.output_tokens ?? undefined,
      cacheReadInputTokens: u.cache_read_input_tokens ?? undefined,
      cacheCreationInputTokens: u.cache_creation_input_tokens ?? undefined,
      cacheCreationEphemeral5mInputTokens: result.rawUsage.cacheCreationEphemeral5mInputTokens,
      cacheCreationEphemeral1hInputTokens: result.rawUsage.cacheCreationEphemeral1hInputTokens,
    },
  };
}

function shapeUsage(
  provider: string,
  raw: CallResult['rawUsage'],
  direction: ModelClass,
  route: CredentialRoute,
  modelId: string,
  // Passed by chat()'s call sites only; chatWithTools / chatWithToolLoop report none.
  providerRequestId?: string
): TokenUsage {
  return {
    provider,
    model: modelId,
    direction,
    route,
    ...raw,
    providerRequestId,
  };
}

/** Running token counts across the underlying calls of one public call. The
 * 5m/1h cache-write split stays `undefined` until a call actually reports
 * it — see {@link TokenUsage.cacheCreationEphemeral5mInputTokens}'s
 * "undefined when absent" contract: a sum defaulting to 0 would claim
 * "reported zero" for calls that never saw the field. `unreported` likewise
 * starts absent and becomes the union of the calls' lists. */
type UsageCounts = CallResult['rawUsage'];

function emptyUsageCounts(): UsageCounts {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationEphemeral5mInputTokens: undefined,
    cacheCreationEphemeral1hInputTokens: undefined,
  };
}

/** Add one call's counts into `total`, in place. */
function addUsageCounts(total: UsageCounts, call: UsageCounts): void {
  total.inputTokens += call.inputTokens;
  total.outputTokens += call.outputTokens;
  total.cacheCreationInputTokens += call.cacheCreationInputTokens;
  total.cacheReadInputTokens += call.cacheReadInputTokens;
  if (call.cacheCreationEphemeral5mInputTokens !== undefined) {
    total.cacheCreationEphemeral5mInputTokens =
      (total.cacheCreationEphemeral5mInputTokens ?? 0) + call.cacheCreationEphemeral5mInputTokens;
  }
  if (call.cacheCreationEphemeral1hInputTokens !== undefined) {
    total.cacheCreationEphemeral1hInputTokens =
      (total.cacheCreationEphemeral1hInputTokens ?? 0) + call.cacheCreationEphemeral1hInputTokens;
  }
  if (call.unreported !== undefined) {
    const seen = total.unreported ?? [];
    // A new array: `call.unreported` is also the list that call's onUsage got.
    total.unreported = USAGE_COUNT_FIELDS.map(([name]) => name).filter(
      (name) => seen.includes(name) || call.unreported!.includes(name)
    );
  }
}

/** Collapse the routes seen across an aggregated result's underlying calls to
 * one {@link CredentialRoute} — the single route if every call agreed, else
 * `'mixed'`, reported rather than picking one arbitrarily and hiding the
 * other. Never called with an empty array: every aggregate return site has
 * made at least one underlying call by the time it returns. */
function combineRoutes(routes: readonly CredentialRoute[]): CredentialRoute {
  const distinct = new Set(routes);
  return distinct.size === 1 ? routes[0] : 'mixed';
}

// ────────────────────────────────────────────────────────────────────
// The three calls, each taking the transport that serves it
// ────────────────────────────────────────────────────────────────────

/**
 * Single-shot LLM call. Streams the response, supports retry with
 * narration, BYOK, and live progress reporting via the auto-injected
 * `report_progress` tool when `onProgress` is set.
 */
export async function chat(
  transport: AnthropicTransport,
  options: ChatOptions
): Promise<ChatReply> {
  const scope = `${transport.provider}.chat`;
  if (options.turns.length === 0) {
    throw new Error(`${scope}() requires at least one turn`);
  }
  throwIfTooManyCacheBreakpoints(options.systemPrompt, options.turns, options.cache);
  validateMaxRetries(options.maxRetries);
  throwIfAborted(options.abortSignal);
  const modelClass: ModelClass = options.modelClass ?? 'reasoning';
  // See ChatOptions.model's doc comment: an explicit id wins over the
  // catalog's class resolution, so two transports pinned to the same
  // `model` answer with the same model regardless of what each one's
  // class table currently maps to.
  const modelId = options.model ?? models[modelClass];

  // A model given the report_progress tool (auto-injected when
  // onProgress is set) may end a turn having called ONLY that tool,
  // with no text yet — smaller models (Haiku) do this readily. That's
  // not a terminal state: acknowledge the progress call (feed a
  // tool_result back) and let the model continue to the actual answer,
  // rather than failing with "no text content". Cap the continuations
  // so a misbehaving model can't loop forever. Usage is summed across
  // the continuation calls; onUsage fires per call.
  const MAX_PROGRESS_CONTINUATIONS = 4;
  let messages: Turn[] = [...options.turns];
  const aggregate = emptyUsageCounts();
  const routesSeen: CredentialRoute[] = [];

  for (let attempt = 0; attempt <= MAX_PROGRESS_CONTINUATIONS; attempt++) {
    const answer = await modelCall(transport, options, (systemPrefix) =>
      buildRequest({
        modelClass,
        systemPrompt: options.systemPrompt,
        turns: messages,
        tools: options.onProgress ? [REPORT_PROGRESS_TOOL] : undefined,
        // A continuation re-sends the growing history; cache its prefix
        // (unless the caller marked a turn).
        cacheConversation: attempt > 0,
        cache: options.cache,
        systemPrefix,
        model: options.model,
        maxTokens: options.maxTokens,
      })
    );
    routesSeen.push(answer.route);

    addUsageCounts(aggregate, answer.rawUsage);
    await fireUsageHook(
      options.onUsage,
      shapeUsage(
        transport.provider,
        answer.rawUsage,
        modelClass,
        answer.route,
        modelId,
        answer.providerRequestId
      ),
      scope
    );

    if (answer.text) {
      if (answer.stopReason && answer.stopReason !== 'end_turn') {
        console.warn(
          `${scope}: response stop_reason=${answer.stopReason} (model=${models[modelClass]}, output_tokens=${answer.rawUsage.outputTokens})`
        );
      }
      return {
        content: answer.text,
        usage: shapeUsage(
          transport.provider,
          aggregate,
          modelClass,
          combineRoutes(routesSeen),
          modelId,
          answer.providerRequestId
        ),
        stopReason: answer.stopReason,
        stopKind: anthropicStopKind(answer.stopReason),
      };
    }

    // No text. If the turn ended on a progress-only tool call and we
    // still have budget, acknowledge it and continue to the answer.
    if (
      answer.stopReason === 'tool_use' &&
      answer.progressToolUses.length > 0 &&
      attempt < MAX_PROGRESS_CONTINUATIONS
    ) {
      const assistantBlocks: ContentBlock[] = answer.progressToolUses.map((p) => ({
        type: 'tool_use',
        id: p.id,
        name: 'report_progress',
        input: p.input,
      }));
      const toolResultBlocks: ContentBlock[] = answer.progressToolUses.map((p) => ({
        type: 'tool_result',
        tool_use_id: p.id,
        content: 'ok',
      }));
      messages = [
        ...messages,
        { role: 'assistant', content: assistantBlocks },
        { role: 'user', content: toolResultBlocks },
      ];
      continue;
    }

    // No text and nothing to continue on — a genuinely empty response.
    throw new EmptyResponseError(
      `${scope}: response had no text content (stop_reason=${answer.stopReason})`,
      { stopReason: answer.stopReason, stopKind: anthropicStopKind(answer.stopReason) }
    );
  }

  throw new Error(
    `${scope}: no text content after ${MAX_PROGRESS_CONTINUATIONS} progress continuations`
  );
}

/**
 * Tool-calling variant. The model decides which tools to invoke
 * against the supplied definitions; we surface every non-progress
 * tool_use to the caller for execution. Single-shot — no automated
 * multi-turn tool dance.
 */
export async function chatWithTools(
  transport: AnthropicTransport,
  options: ChatWithToolsOptions
): Promise<ChatWithToolsResult> {
  const scope = `${transport.provider}.chatWithTools`;
  if (options.turns.length === 0) {
    throw new Error(`${scope}() requires at least one turn`);
  }
  throwIfTooManyCacheBreakpoints(options.systemPrompt, options.turns, options.cache);
  if (options.tools.length === 0) {
    throw new Error(`${scope}() requires at least one tool`);
  }
  validateMaxRetries(options.maxRetries);
  throwIfAborted(options.abortSignal);
  const modelClass: ModelClass = options.modelClass ?? 'reasoning';
  const modelId = options.model ?? models[modelClass];
  const augmentedTools = options.onProgress
    ? [...options.tools, REPORT_PROGRESS_TOOL]
    : options.tools;

  const answer = await modelCall(transport, options, (systemPrefix) =>
    buildRequest({
      modelClass,
      systemPrompt: options.systemPrompt,
      turns: options.turns,
      tools: augmentedTools,
      cache: options.cache,
      systemPrefix,
      model: options.model,
      maxTokens: options.maxTokens,
    })
  );

  if (answer.stopReason && answer.stopReason !== 'end_turn' && answer.stopReason !== 'tool_use') {
    console.warn(
      `${scope}: response stop_reason=${answer.stopReason} (model=${modelId}, output_tokens=${answer.rawUsage.outputTokens})`
    );
  }

  const usage = shapeUsage(transport.provider, answer.rawUsage, modelClass, answer.route, modelId);
  await fireUsageHook(options.onUsage, usage, scope);

  return {
    toolUses: answer.toolUses,
    text: answer.text,
    stopReason: answer.stopReason,
    stopKind: anthropicStopKind(answer.stopReason),
    usage,
  };
}

/**
 * Multi-turn tool-using chat. The caller supplies an executor; this
 * function runs the model → execute tools → feed results back loop
 * internally until the model produces a text-only response (or the
 * iteration cap fires).
 *
 * Each loop iteration is a full Anthropic call. Tool execution
 * happens between iterations; tool failures are surfaced to the model
 * as `tool_result` blocks with `is_error: true` so it can recover
 * (apologise, retry, switch approach) rather than the loop crashing.
 *
 * Usage and progress hooks fire per-iteration. Returned `usage` is
 * the sum across all iterations of the loop, so cost accounting at
 * the call site stays per-conversation-turn.
 */
export async function chatWithToolLoop(
  transport: AnthropicTransport,
  options: ChatWithToolLoopOptions
): Promise<ChatWithToolLoopResult> {
  const scope = `${transport.provider}.chatWithToolLoop`;
  if (options.turns.length === 0) {
    throw new Error(`${scope}() requires at least one turn`);
  }
  throwIfTooManyCacheBreakpoints(options.systemPrompt, options.turns, options.cache);
  if (options.tools.length === 0) {
    throw new Error(`${scope}() requires at least one tool`);
  }
  validateMaxRetries(options.maxRetries);
  const modelClass: ModelClass = options.modelClass ?? 'reasoning';
  const modelId = options.model ?? models[modelClass];
  const augmentedTools = options.onProgress
    ? [...options.tools, REPORT_PROGRESS_TOOL]
    : options.tools;
  const maxIterations = Math.max(1, options.maxIterations ?? 5);

  // Working message history: we append to this as the loop progresses.
  // The initial state mirrors what the consumer passed in.
  let messages: Turn[] = [...options.turns];

  const allToolUses: ToolUse[] = [];
  const allToolResults: ChatWithToolLoopResult['toolResults'] = [];
  const routesSeen: CredentialRoute[] = [];
  // Counts only — the full TokenUsage (provider/model/direction/route) is
  // built at each return site via shapeUsage, once the routes every
  // underlying call actually used are known.
  const aggregateUsage = emptyUsageCounts();

  let iteration = 0;
  while (iteration < maxIterations) {
    iteration += 1;

    // Abort check at the top of each iteration so the previous
    // iteration's onUsage / onIteration hook can abort cleanly via
    // its captured AbortController. The in-flight LLM call has
    // already settled and its tokens are recorded; what we prevent
    // is starting the NEXT iteration.
    throwIfAborted(options.abortSignal);

    const answer = await modelCall(transport, options, (systemPrefix) =>
      buildRequest({
        modelClass,
        systemPrompt: options.systemPrompt,
        turns: messages,
        tools: augmentedTools,
        // Each iteration re-sends the growing history; a breakpoint on the last
        // message lets the next read this prefix from cache, unless the caller
        // marked a turn.
        cacheConversation: true,
        cache: options.cache,
        systemPrefix,
        model: options.model,
        maxTokens: options.maxTokens,
      })
    );

    routesSeen.push(answer.route);

    // Per-iteration usage hook + aggregate tally.
    const iterUsage = shapeUsage(
      transport.provider,
      answer.rawUsage,
      modelClass,
      answer.route,
      modelId
    );
    addUsageCounts(aggregateUsage, answer.rawUsage);
    await fireUsageHook(options.onUsage, iterUsage, scope);

    if (options.onIteration) {
      try {
        await options.onIteration({
          iteration,
          toolUses: answer.toolUses,
          stopReason: answer.stopReason,
        });
      } catch (err) {
        console.warn('chatWithToolLoop: onIteration callback threw', err);
      }
    }

    // No more tools to call — we have the model's final answer.
    if (answer.toolUses.length === 0) {
      return {
        text: answer.text,
        toolUses: allToolUses,
        toolResults: allToolResults,
        iterations: iteration,
        usage: shapeUsage(
          transport.provider,
          aggregateUsage,
          modelClass,
          combineRoutes(routesSeen),
          modelId
        ),
      };
    }

    allToolUses.push(...answer.toolUses);

    // Build the assistant content this iteration produced, including
    // both the text (if any) and the tool_use blocks. The next call
    // must include this verbatim so the model recognises the
    // tool_result blocks that follow.
    const assistantBlocks: ContentBlock[] = [];
    if (answer.text) {
      assistantBlocks.push({ type: 'text', text: answer.text });
    }
    for (const u of answer.toolUses) {
      assistantBlocks.push({
        type: 'tool_use',
        id: u.id,
        name: u.name,
        input: u.input,
      });
    }

    // Execute each tool_use; collect tool_result blocks.
    const toolResultBlocks: ContentBlock[] = [];
    for (const use of answer.toolUses) {
      // Never collapsed: this adapter's ContentBlock already mirrors
      // Anthropic's own wire shape, so an image/document block the
      // executor returns passes through unchanged into tool_result.content.
      let content: string | ContentBlock[];
      let isError = false;
      try {
        content = await options.executor(use);
      } catch (err) {
        content = err instanceof Error ? err.message : String(err);
        isError = true;
      }
      toolResultBlocks.push({
        type: 'tool_result',
        tool_use_id: use.id,
        content,
        is_error: isError || undefined,
      });
      allToolResults.push({ toolUseId: use.id, content, isError });
    }

    // Append both sides to the working message history and loop.
    messages = [
      ...messages,
      { role: 'assistant', content: assistantBlocks },
      { role: 'user', content: toolResultBlocks },
    ];
  }

  // Iteration cap hit while the model was still calling tools. Rather than
  // return an empty answer (the model never wrote its final response), make
  // one FINAL call with the tools removed — forcing it to synthesise a written
  // answer from the history it built, instead of nothing. If this final call
  // itself fails, degrade to the empty text rather than throwing, unless the
  // caller has aborted: then the abort's error is thrown.
  throwIfAborted(options.abortSignal);
  try {
    const finalAnswer = await modelCall(transport, options, (systemPrefix) =>
      buildRequest({
        modelClass,
        systemPrompt: options.systemPrompt,
        turns: messages,
        tools: [], // no tools → the model must answer in text
        // As in the iterations: the adapter's mark, unless a turn is caller-marked.
        cacheConversation: true,
        cache: options.cache,
        systemPrefix,
        model: options.model,
        maxTokens: options.maxTokens,
      })
    );
    routesSeen.push(finalAnswer.route);
    const finalUsage = shapeUsage(
      transport.provider,
      finalAnswer.rawUsage,
      modelClass,
      finalAnswer.route,
      modelId
    );
    addUsageCounts(aggregateUsage, finalAnswer.rawUsage);
    await fireUsageHook(options.onUsage, finalUsage, scope);
    return {
      text: finalAnswer.text,
      toolUses: allToolUses,
      toolResults: allToolResults,
      iterations: iteration,
      usage: shapeUsage(
        transport.provider,
        aggregateUsage,
        modelClass,
        combineRoutes(routesSeen),
        modelId
      ),
    };
  } catch (err) {
    // An abort is the caller's, not a failure of the call: it is thrown.
    throwIfAborted(options.abortSignal);
    console.warn(`${scope}: final synthesis call failed`, err);
    return {
      text: '',
      toolUses: allToolUses,
      toolResults: allToolResults,
      iterations: iteration,
      usage: shapeUsage(
        transport.provider,
        aggregateUsage,
        modelClass,
        combineRoutes(routesSeen),
        modelId
      ),
    };
  }
}
