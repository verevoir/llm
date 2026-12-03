/**
 * @verevoir/llm — provider-agnostic LLM call surface.
 *
 * The core export holds shared types, accounting helpers, and the
 * `chat()` contract that every provider adapter implements. SDK
 * adapters live in subpaths (./anthropic, ./google planned). Consumers
 * import the subpath(s) they use; the unused SDK never enters their
 * bundle.
 */

// ────────────────────────────────────────────────────────────────────
// Core types
// ────────────────────────────────────────────────────────────────────

/**
 * Model-class semantic — what kind of work the call is doing.
 *
 * - `reasoning`: open-ended judgement, cross-document synthesis,
 *   nuanced chat. The conservative default for sites that have to
 *   think across context.
 * - `drafting`: produce substantial new content — code, prose, drafts.
 *   The mid-tier workhorse, between reasoning and extraction. Maps to
 *   Sonnet on Anthropic; on providers with no distinct mid it resolves
 *   up to the reasoning model.
 * - `extraction`: structured turn-text-into-shape tasks (URLs from a
 *   conversation, config from a paragraph). Quick, predictable,
 *   constrained output. Smallest competent model.
 *
 * Adapters map each class to a concrete provider model id (e.g.
 * `reasoning` → `claude-opus-4-7` on Anthropic). The class travels
 * through to {@link TokenUsage} as `direction` so cost rollups can
 * break down spend per direction natively.
 */
export type ModelClass = 'reasoning' | 'drafting' | 'extraction';

// Price book (STDIO-pricing) — USD-per-token lookup, fetched at start-up and
// refreshed periodically by the caller. See src/pricing.ts for the full
// design note; this package does no cost arithmetic beyond that lookup.
export * from './pricing.js';

// Model-span hook (STDIO-500) — optional, fail-soft per-call instrumentation so
// a consumer can audit every model call, not only delegated ones.
export {
  setModelSpanSink,
  emitModelSpan,
  type ModelSpan,
  type ModelSpanSink,
} from './audit-hook.js';

// Advisor pair (STDIO-574) — a cheap executor's tool loop carries a
// consult_advisor tool answered by a stronger, caller-bound model.
export { withAdvisor, type AdvisorConfig, type ConsultInfo } from './pair.js';

/**
 * Per-turn content. Plain `string` is the convenient v0 shape for
 * pure-text conversations. `ContentBlock[]` carries structured
 * content needed for multi-turn tool loops (tool_use + tool_result
 * blocks) and lays the schema for future multimodal blocks (image,
 * document) without a second migration.
 *
 * Adapters accept either form; pass a string if you have no
 * structure to preserve.
 */
export type TurnContent = string | ContentBlock[];

/**
 * Discriminated union of message-content blocks. Mirrors Anthropic's
 * native shape so the adapter doesn't have to translate. `image` and
 * `document` carry inline base64 data the same way Anthropic's own
 * SDK does, so `@verevoir/llm/anthropic` passes them through unchanged
 * — both as user-turn content and inside a `tool_result`'s own
 * `content`. Adapters that don't support a given block kind (every
 * adapter except Anthropic, for `image`/`document`; Google for
 * `tool_result`, etc.) surface {@link UnsupportedContentBlockError}
 * rather than silently dropping or stringifying it — see {@link
 * collapseContentToText}.
 */
export type ContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      source: {
        type: 'base64';
        media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
        data: string;
      };
    }
  | {
      type: 'document';
      source: { type: 'base64'; media_type: 'application/pdf'; data: string };
    }
  | {
      type: 'tool_use';
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: 'tool_result';
      tool_use_id: string;
      /**
       * Result returned by the tool. A plain `string` behaves exactly
       * as before this field widened — use JSON for structured text
       * results. `ContentBlock[]` lets a tool return an `image` or
       * `document` (or `text`) block straight through on an adapter
       * that can carry it (currently only `@verevoir/llm/anthropic` —
       * see {@link ToolExecutor}); an adapter that cannot carry a
       * block found here throws {@link UnsupportedContentBlockError}
       * rather than silently dropping or stringifying it.
       */
      content: string | ContentBlock[];
      /** True when the tool errored; the model treats it as a failure. */
      is_error?: boolean;
    };

/**
 * Thrown by {@link collapseContentToText} when a provider that can
 * only carry text content — every adapter except
 * `@verevoir/llm/anthropic` — is handed a {@link ContentBlock} it
 * cannot represent (an `image`, `document`, `tool_use`, or
 * `tool_result` block appearing where only `text` is meaningful).
 * Named by `provider` and `blockType` so the failure is attributable,
 * never a silent drop or a stringified block object.
 */
export class UnsupportedContentBlockError extends Error {
  constructor(
    public readonly provider: string,
    public readonly blockType: string
  ) {
    super(`${provider} cannot carry a '${blockType}' content block here`);
    this.name = 'UnsupportedContentBlockError';
  }
}

/**
 * Collapse {@link TurnContent} — or a {@link ContentBlock}'s own
 * `tool_result.content` — to the plain string a text-only provider
 * needs. A `string` passes through unchanged. A `ContentBlock[]`
 * collapses to its concatenated `text` when EVERY block is `type:
 * 'text'`; the first block of any other type throws {@link
 * UnsupportedContentBlockError} naming `provider` and that block's
 * type, rather than silently dropping it or stringifying the block
 * object.
 *
 * Used by every adapter except `@verevoir/llm/anthropic`, whose own
 * native wire shape already mirrors `ContentBlock` — it passes
 * `image` and `document` blocks through unchanged instead of calling
 * this.
 */
export function collapseContentToText(provider: string, content: TurnContent): string {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type !== 'text') {
      throw new UnsupportedContentBlockError(provider, block.type);
    }
    parts.push(block.text);
  }
  return parts.join('');
}

// ────────────────────────────────────────────────────────────────────
// Classifying a failed call
// ────────────────────────────────────────────────────────────────────

/**
 * What went wrong with a provider call, in terms that hold across every
 * provider. A closed union: a caller can switch on it exhaustively.
 * Every member is one {@link classifyLlmError} can return.
 *
 * - `authentication`: the provider rejected the credential (HTTP 401).
 * - `permission`: the credential is valid but not allowed to do this
 *   (HTTP 403).
 * - `rate-limited`: the provider's rate limit was reached (HTTP 429).
 * - `overloaded`: the provider said it is overloaded (HTTP 529). Only
 *   Anthropic signals this separately; the others report overload as an
 *   ordinary 5xx, which is `unavailable`.
 * - `unavailable`: the provider failed on its side or could not be
 *   reached (any other HTTP 5xx, or a connection failure).
 * - `invalid-request`: the provider refused the request itself (any
 *   other HTTP 4xx).
 * - `timeout`: the call ran out of time (HTTP 408, an SDK request
 *   timeout, or a claude-cli idle / turn timeout).
 * - `empty-response`: the call succeeded but the reply had no text (an
 *   {@link EmptyResponseError}).
 * - `other`: anything not recognised as one of the above.
 *
 * There is deliberately no `aborted` kind: a call cancelled through
 * {@link ChatOptions.abortSignal} rejects with the signal's own reason,
 * which the caller already holds.
 */
export type LlmErrorKind =
  | 'authentication'
  | 'permission'
  | 'rate-limited'
  | 'overloaded'
  | 'unavailable'
  | 'invalid-request'
  | 'timeout'
  | 'empty-response'
  | 'other';

/** What {@link classifyLlmError} says about an error a call rejected
 * with. A plain object: nothing is thrown as, or wrapped in, one. */
export interface LlmFailure {
  /** What went wrong — see {@link LlmErrorKind}. */
  kind: LlmErrorKind;
  /** Whether a later attempt at the same call may succeed. It says
   * nothing about how long to wait, and the adapter has already made its
   * own retries (where it has them) before the error reached the caller. */
  retryable: boolean;
}

/** The kinds a later attempt may get past. Every other kind is not
 * retryable. */
const RETRYABLE_KINDS: ReadonlySet<LlmErrorKind> = new Set<LlmErrorKind>([
  'rate-limited',
  'overloaded',
  'unavailable',
  'timeout',
]);

/**
 * What every adapter's `chat()` throws when the call succeeded but the
 * reply had no text. Its `message` is the adapter's own, unchanged
 * (`<provider>.chat: response had no text content (…)`, with the finish
 * reason), and its `name` is left as `Error`, so everything a caller
 * could already read on this error reads the same. The class exists so
 * {@link classifyLlmError} — or a caller's own `instanceof` — can
 * recognise the failure without reading that message.
 *
 * `stopReason` and `stopKind` say why the reply stopped, as on
 * {@link ChatReply}. Every adapter that throws this passes both; built
 * without the second argument, they are `''` and `'other'`.
 */
export class EmptyResponseError extends Error {
  readonly stopKind: StopKind;
  readonly stopReason: string;

  constructor(message: string, stop?: { stopKind: StopKind; stopReason: string }) {
    super(message);
    this.stopKind = stop?.stopKind ?? 'other';
    this.stopReason = stop?.stopReason ?? '';
  }
}

/** The `code` the claude-cli adapter puts on its two timeout errors: the
 * one-shot idle timeout and the held-session turn timeout. Spelled out
 * here, not imported, so the core does not load that adapter; a test
 * holds them equal to the adapter's own exported constants. */
const CLAUDE_CLI_TIMEOUT_CODES: ReadonlySet<unknown> = new Set([
  'CLAUDE_CLI_IDLE_TIMEOUT',
  'CLAUDE_CLI_SESSION_TURN_TIMEOUT',
]);

/** Provider error-type strings that identify a failure when the error
 * carries no HTTP status. The Anthropic SDK reports an error that arrives
 * part-way through a streamed response this way: the stream opened with
 * a 200, so there is no failing status, only the event's `type`. */
const ERROR_TYPE_KINDS: Readonly<Record<string, LlmErrorKind>> = {
  overloaded_error: 'overloaded',
  rate_limit_error: 'rate-limited',
  api_error: 'unavailable',
  timeout_error: 'timeout',
};

/** Class names the Anthropic and OpenAI SDKs give a failure that never
 * got an HTTP response. Matched by name so the core stays SDK-free. */
const ERROR_CLASS_KINDS: Readonly<Record<string, LlmErrorKind>> = {
  APIConnectionTimeoutError: 'timeout',
  APIConnectionError: 'unavailable',
};

function kindForStatus(status: number): LlmErrorKind | undefined {
  if (status === 401) return 'authentication';
  if (status === 403) return 'permission';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate-limited';
  if (status === 529) return 'overloaded';
  if (status >= 400 && status <= 499) return 'invalid-request';
  if (status >= 500 && status <= 599) return 'unavailable';
  return undefined;
}

function kindOf(err: unknown): LlmErrorKind {
  if (err === null || err === undefined) return 'other';
  if (err instanceof EmptyResponseError) return 'empty-response';
  const candidate = err as { status?: unknown; type?: unknown; code?: unknown };
  // Set membership is by identity, so a code that is not one of these very
  // strings — a number, an object that stringifies to one — never matches.
  if (CLAUDE_CLI_TIMEOUT_CODES.has(candidate.code)) return 'timeout';
  if (typeof candidate.status === 'number') {
    const byStatus = kindForStatus(candidate.status);
    if (byStatus) return byStatus;
  }
  if (typeof candidate.type === 'string' && Object.hasOwn(ERROR_TYPE_KINDS, candidate.type)) {
    return ERROR_TYPE_KINDS[candidate.type];
  }
  // `constructor` is absent on a null-prototype object; no row matches then.
  const className = err.constructor?.name;
  if (Object.hasOwn(ERROR_CLASS_KINDS, className)) return ERROR_CLASS_KINDS[className];
  return 'other';
}

/**
 * Say what went wrong with a call, given the error it rejected with. The
 * adapters throw what they always threw — the provider SDK's own error,
 * or this library's own — and a caller that wants a provider-neutral
 * answer passes the caught error here. Nothing is wrapped or changed:
 * the error is only read.
 *
 * Read in this order, first match wins:
 *
 * 1. An {@link EmptyResponseError}: `empty-response`.
 * 2. A string `code` that is one of the claude-cli adapter's two timeout
 *    codes (`CLAUDE_CLI_IDLE_TIMEOUT`, `CLAUDE_CLI_SESSION_TURN_TIMEOUT`):
 *    `timeout`.
 * 3. A numeric `status` (the HTTP status every SDK here puts on its API
 *    errors): 401, 403, 408, 429 and 529 each have their own kind; any
 *    other 4xx is `invalid-request` and any other 5xx is `unavailable`.
 *    A status outside 400–599, or one that is not a number (it is never
 *    coerced), identifies nothing.
 * 4. A string `type` naming a provider error type, for an error with no
 *    usable status (see {@link ERROR_TYPE_KINDS}).
 * 5. The error's class name, for a failure that never got a response
 *    (see {@link ERROR_CLASS_KINDS}).
 * 6. Otherwise `other`.
 *
 * The error's message text is never read: a message can hold anything,
 * including a number that only looks like a status.
 */
export function classifyLlmError(err: unknown): LlmFailure {
  const kind = kindOf(err);
  return { kind, retryable: RETRYABLE_KINDS.has(kind) };
}

/** A single message in a conversation. */
export interface Turn {
  role: 'user' | 'assistant';
  content: TurnContent;
  /**
   * When `true`, the request carries a `cache_control` breakpoint on this
   * turn's last block, at the lifetime {@link ChatOptions.cache} chooses
   * (a mark has no lifetime of its own). A string turn is sent as one text
   * block. `false` or absent leaves the turn unmarked.
   *
   * - When any turn of a request is marked, the adapter adds no conversation
   *   mark of its own to that request: the caller's marks stand alone.
   * - `cache: 'none'` places no marks, the caller's included. `'prefix'`
   *   stops only the adapter's own marks, so a caller's mark is kept.
   * - A request carries at most four breakpoints (the provider's limit), and
   *   the system prompt's counts when one is sent: an empty prompt (`''`)
   *   sends no prompt block and is not counted, so four turns may be marked.
   *   A request with more is refused before anything is sent, with a plain `Error`
   *   whose message starts `Turn.cacheMark: this request would carry`.
   * - A marked turn whose content is an empty array has no block to mark: it
   *   places nothing and is not counted.
   *
   * Honoured by `@verevoir/llm/anthropic` and `@verevoir/llm/vertex` on
   * `chat`, `chatWithTools` and `chatWithToolLoop`. Ignored by every other
   * adapter, `@verevoir/llm/claude-cli` included, as `cache` is.
   */
  cacheMark?: boolean;
}

/**
 * Which credential mechanism actually authenticated a call — reported
 * POSITIVELY on every {@link TokenUsage}, never left to be inferred from
 * what is absent. Every adapter sets this at the exact point it already
 * knows the answer (e.g. the Anthropic adapter's `resolveClient` already
 * computes whether a call used the subscription token or the metered key;
 * before this field existed, that fact was computed and discarded rather
 * than reported).
 *
 * `'api-key'` covers every metered-key provider, and — for now — any
 * adapter with only one credential path (Google, the OpenAI-compatible
 * factory). `'subscription-oauth'` is the Anthropic Claude subscription
 * token path. `'mixed'` is for an AGGREGATED result (e.g.
 * {@link ChatWithToolLoopResult.usage}, which sums usage across several
 * underlying calls) whose calls did not all use the same route — reported
 * rather than picking one arbitrarily and hiding that the other happened.
 * `'google-cloud'` is a Vertex AI route, with no API key — the
 * `@verevoir/llm/vertex` and `@verevoir/llm/vertex-openai` routes. Its
 * credential is Google Cloud's standard credentials flow, or, on
 * `@verevoir/llm/vertex`, the fixed token `ANTHROPIC_VERTEX_ACCESS_TOKEN`.
 *
 * New adapters or new mechanisms add new values here rather than reusing
 * one that does not describe them.
 */
export type CredentialRoute = 'api-key' | 'subscription-oauth' | 'google-cloud' | 'mixed';

/**
 * The kind of malformation recorded when a provider's reported cost is not a
 * finite, non-negative number: `'negative'` (a number below zero),
 * `'non-finite'` (NaN or ±Infinity), or, for a non-number, its type name.
 * The union holds only what a parsed JSON reply can contain (the adapter
 * reads a JSON payload), so it has no `'bigint'`, `'symbol'` or `'function'`.
 * Never the value itself.
 */
export type CostInvalidKind =
  'negative' | 'non-finite' | 'string' | 'boolean' | 'null' | 'array' | 'object';

/**
 * The four token counts a {@link TokenUsage} carries. The order declared here
 * is the order {@link TokenUsage.unreported} lists them in.
 */
export type UsageCountName =
  'inputTokens' | 'outputTokens' | 'cacheCreationInputTokens' | 'cacheReadInputTokens';

/**
 * Per-call token + provenance record. Returned alongside every reply.
 * The (provider, model, direction) triple is the model-direction grid
 * used for cost rollups.
 */
export interface TokenUsage {
  /** Provider id, e.g. `anthropic`, `google`. */
  provider: string;
  /** Concrete model id used for the call, e.g. `claude-opus-4-7`. */
  model: string;
  /** The model-class semantic the caller asked for. */
  direction: ModelClass;
  /** Which credential mechanism served this call — see {@link CredentialRoute}. */
  route: CredentialRoute;
  /**
   * The version of the SUBSTRATE that served this call, when the substrate
   * is an external program whose version can drift independently of this
   * package's own release — e.g. the installed `claude` CLI binary
   * (`@verevoir/llm/claude-cli`). `undefined` for a direct API adapter
   * (Anthropic, Google, OpenAI-compatible): there the wire protocol is
   * this package's own responsibility, so nothing about "which version
   * answered" is unknown or needs reporting the same way.
   *
   * Same field family as {@link route}, one level down: `route` answers
   * WHICH credential mechanism served a call; this answers WHICH VERSION
   * of that mechanism did. Recorded for the same reason `route` is — a
   * call whose substrate version is not attributable cannot be compared
   * across a version change. Concretely, this is what lets a controlled
   * CLI upgrade be isolated as the one variable that changed between two
   * otherwise-identical runs, rather than an unrecorded confound.
   */
  substrateVersion?: string;
  /** Standard input tokens. */
  inputTokens: number;
  /** Output tokens (completion + tool-use args). */
  outputTokens: number;
  /** Tokens written to provider cache on this call. */
  cacheCreationInputTokens: number;
  /** Tokens read from provider cache on this call. */
  cacheReadInputTokens: number;
  /**
   * Anthropic's 5-minute-TTL cache-write tokens, when the call used extended
   * cache TTLs and the provider reported the split. `undefined` on every
   * other call — most calls don't use extended TTLs, and no adapter besides
   * Anthropic's reports this split. See `src/otel.ts` for the matching span
   * attribute (not part of the GenAI semconv, so it's a custom one there).
   */
  cacheCreationEphemeral5mInputTokens?: number;
  /**
   * Anthropic's 1-hour-TTL cache-write tokens — see
   * {@link cacheCreationEphemeral5mInputTokens}.
   */
  cacheCreationEphemeral1hInputTokens?: number;
  /**
   * The counts the provider's reply did not carry (missing or `null`). Such a
   * count's number field above is still 0, so this is how a caller tells a
   * count the provider did not send apart from one it sent as 0. A count
   * reported as 0 is not listed.
   *
   * In {@link UsageCountName} order, with no duplicates; absent (not `[]`)
   * when all four counts were reported. A summed usage (a `chat` continued
   * after a progress-only reply, `chatWithToolLoop`) lists every count any
   * call in the sum left out, while each call's `onUsage` lists only that
   * call's own.
   *
   * Only `@verevoir/llm/anthropic` and `@verevoir/llm/vertex` set it. On every
   * other adapter its absence means "not examined", not "all reported".
   */
  unreported?: readonly UsageCountName[];
  /**
   * The provider's own id for this call, when `chat()`'s adapter can get
   * one — real, but not always a literal HTTP `request-id` header: the
   * Anthropic and Vertex adapters use the response's `request-id` header as
   * the SDK gives it, streamed or whole, and the message id when the
   * response carries no such header; the OpenAI, DeepSeek and OpenAI-compatible
   * adapters use the SDK response object's own `id` field. `undefined`
   * when the adapter has none to offer (currently: Google), and on every
   * adapter's `chatWithTools` / `chatWithToolLoop` paths, which don't yet
   * wire this through.
   */
  providerRequestId?: string;
  /**
   * The provider's own reported cost for this call, in USD, when the
   * provider's payload carries one (e.g. Claude Code's terminal result
   * event's `total_cost_usd`). NEVER COMPUTED from a price table — this
   * is the provider's own figure, relayed as-is (a `-0` becomes `0`), or `undefined` when the
   * adapter's transport doesn't see one (or sees a value that is not a
   * finite number >= 0). A missing or malformed value is never turned
   * into a default `0` or a `NaN`; a genuine reported `0` IS relayed.
   *
   * The CLI's OWN reported cost, relayed as-is: API-equivalent on a
   * subscription login, but BILLED money on a metered Console login. The
   * field does not know which (see claude-cli's env.ts for why either
   * login can be reached). Do not read it as "not billed".
   * Only claude-cli sets it; for the API adapters, cost comes from the
   * PriceBook, not from here.
   */
  costUsdReported?: number;
  /**
   * claude-cli only: set when the CLI sent a `total_cost_usd` that was not
   * a finite number >= 0 — the kind of malformation (see
   * {@link CostInvalidKind}) — so a malformed field is
   * distinguishable from a missing one. {@link costUsdReported} is absent
   * in that case. Absent when the field was missing or valid.
   */
  costUsdReportedInvalidType?: CostInvalidKind;
  /**
   * claude-cli only: the CLI's own session id for this call, kept purely
   * for correlation. Reused across EVERY turn on a held session, so —
   * unlike {@link providerRequestId} — it is never unique per call, and
   * must never be read as one. `undefined` on every other adapter, and
   * on claude-cli's own one-shot path too (there it would just duplicate
   * `providerRequestId`'s own value).
   */
  sessionId?: string;
}

/** Live-progress narration emitted by the model during a long call. */
export interface ProgressInfo {
  /** Progress in 5–90 (the system handles 0 and 100). */
  percent: number;
  /** Short customer-facing status message. */
  message: string;
}

/** Information passed to {@link ChatOptions.onRetry} before each retry. */
export interface ChatRetryInfo {
  /** 1-indexed retry attempt; the original call is attempt 0. */
  attempt: number;
  /** The most retries that will be made before giving up: the call's `maxRetries`, 3 when not given. */
  maxAttempts: number;
  /** Milliseconds we're about to wait before this retry. */
  delayMs: number;
  /** Short human-readable reason — suitable for chat narration. */
  reason: string;
}

/** Options for a single LLM call. */
export interface ChatOptions {
  systemPrompt: string;
  turns: Turn[];
  /**
   * Per-user (BYOK) API key. When null/undefined the adapter falls
   * back to the platform default (e.g. an env var).
   */
  apiKey?: string | null;
  /** Defaults to `'reasoning'` — the conservative choice. */
  modelClass?: ModelClass;
  /**
   * Optional per-call output-token ceiling override. Each adapter has an
   * internal default appropriate to its own transport (the Anthropic
   * adapter's is documented at its `MAX_TOKENS` constant, itself raised
   * once already on direct evidence — a real diff that truncated four of
   * five review lenses at the previous ceiling). `undefined` uses the
   * adapter's own default, so an existing caller sees no change.
   *
   * Not every adapter has an equivalent lever: `@verevoir/llm/claude-cli`
   * shells out to `claude -p`, which has no confirmed flag for an
   * output-token ceiling (unlike `--model`, nothing in its own `--help`
   * documents one) — that adapter accepts and silently ignores this
   * field rather than throwing, so the shared `ChatOptions` shape stays
   * uniform across adapters; its own file header discloses the gap
   * rather than leaving a caller to discover it by the field quietly
   * doing nothing.
   */
  maxTokens?: number;
  /**
   * Whether the reply comes as a stream (`true`, and absent) or as one whole
   * response (`false`), for a proxy or transport that does not carry
   * server-sent events.
   *
   * Acted on by `@verevoir/llm/anthropic` and `/vertex`, on `chat`,
   * `chatWithTools` and every call `chatWithToolLoop` makes. With `false`
   * each request is the SDK's `messages.create`, given a timeout (see
   * {@link ChatOptions.wholeRequestTimeoutMs}) and `abortSignal`, so an abort
   * ends a whole request in flight. The reply is read exactly as a stream's
   * final message is, so the text, tool calls, stop reason, usage and span
   * are the same. The retry policy applies to it as to a stream; a whole
   * request that times out is sent again at once, as a stream that times out
   * is. `onProgress` is called once the reply has arrived, once for each
   * `report_progress` call it holds, rather than live.
   *
   * On `/anthropic` and `/vertex` a value that is not a boolean is refused,
   * with a plain error naming this option, before anything is sent.
   * `/claude-cli` accepts and ignores it, as it does `maxTokens`. Every
   * other adapter accepts and ignores it too.
   */
  stream?: boolean;
  /**
   * The timeout of a whole request (`stream: false`), a whole number of
   * milliseconds from 1 to 2147483647 (2^31 − 1, the longest a Node timer
   * holds). Absent, a whole request is given the SDK's own default request
   * timeout, the `DEFAULT_TIMEOUT` of the route's client class. With
   * `stream: false`, any other value is refused, with a plain error naming
   * this option, before anything is sent.
   *
   * For a whole request only: a stream is not given it, and its value is not
   * read. A reply that may take longer than the default should be streamed or
   * given a longer timeout here: as a whole request is always given a
   * timeout, the SDK does not make its refusal of an unstreamed request whose
   * `max_tokens` it expects to take longer than ten minutes, which it makes
   * only of a call given none.
   *
   * Acted on by `@verevoir/llm/anthropic` and `/vertex`; every other adapter
   * accepts and ignores it.
   */
  wholeRequestTimeoutMs?: number;
  /**
   * Optional control over provider prompt caching for this call.
   *
   * - `'default'` (and absent) — the adapter's standard cache breakpoints
   *   with the provider's default lifetime (five minutes on Anthropic).
   * - `'none'` — no cache breakpoint anywhere in the request, so the call
   *   writes nothing to the cache (and, having no breakpoint, reads nothing
   *   from it). For a call whose prefix nothing will read again: a cache
   *   write is billed at a premium over plain input, and that premium only
   *   pays back when a later call reads the entry.
   * - `'prefix'` — the adapter's own breakpoint is the one on the system
   *   prompt (which caches the tools and the system prompt together), and it
   *   places none on the conversation; a caller's {@link Turn.cacheMark} is kept.
   *   For a call that shares its system prompt with sibling
   *   calls but whose own conversation nothing else will read. Within one
   *   tool loop this means every iteration re-sends the conversation
   *   uncached: more plain input tokens per iteration, in exchange for
   *   never paying the cache-write premium on the conversation. That pays
   *   only when the conversation is short or nothing will read it again.
   *   The provider's minimum cacheable length still applies to the system
   *   prompt: a prefix shorter than it is not cached under any value. With an
   *   empty `systemPrompt` there is no breakpoint on the system prompt, so the
   *   tools are not cached by one.
   *
   * An empty `systemPrompt` (`''`) sends no prompt block under any value, and
   * so places no breakpoint on it; any transport identity block is still sent,
   * unmarked. A prompt of white space is text and is sent as a block, marked
   * except under `'none'`.
   *
   * There is deliberately no longer-lifetime value: a longer cache lifetime
   * costs more to write and nothing needs it, and an option nobody asks for
   * is surface to maintain. Any other value, from an untyped caller, is
   * treated as `'default'`.
   *
   * `'none'` also drops the caller's {@link Turn.cacheMark}s.
   *
   * Only `@verevoir/llm/anthropic` and `@verevoir/llm/vertex` act on this, on
   * `chat`, `chatWithTools` and every call `chatWithToolLoop` makes. Every
   * other adapter accepts and ignores it: they place no cache breakpoints of
   * their own, so there is nothing for it to change.
   */
  cache?: 'none' | 'default' | 'prefix';
  /**
   * Optional EXACT model id, bypassing `modelClass` resolution entirely.
   *
   * `modelClass` is deliberately class-based — a family-level semantic
   * ("reasoning", "drafting", "extraction") that each adapter resolves to
   * its own current id, so decisions key on provider/family and a
   * version bump upgrades every caller in one place (see
   * {@link ModelCatalogEntry}'s own doc comment). That is the right
   * default for almost every caller, and stays the default here: setting
   * only `modelClass` (or nothing) behaves exactly as before this field
   * existed.
   *
   * `model` exists for the narrow, real exception: a caller for whom the
   * SAME model answering across two different transports of the SAME
   * provider is itself the thing being verified. Two substrates of one
   * provider — a direct API call (`@verevoir/llm/anthropic`) and
   * `claude -p` (`@verevoir/llm/claude-cli`) — can each resolve
   * `modelClass` to a different concrete id: the API path takes whatever
   * `models[modelClass]` currently is in its own catalog; the CLI path,
   * having no model catalog of its own by design (see that adapter's own
   * file header — it is deliberately never registered into the shared
   * catalog), takes whatever the local `claude` install defaults to. A
   * caller that judges the same commit twice, once through each
   * transport, and treats disagreement between the two as a signal,
   * needs BOTH calls to have used the identical model — not two models
   * that merely share a class label. `model`, set identically on both
   * calls, is that guarantee.
   *
   * When set, this WINS over `modelClass` for the id an adapter actually
   * sends/reports — `modelClass` may still be read for other purposes
   * (e.g. `TokenUsage.direction`, which stays a class semantic even when
   * the id is pinned) but is never used to choose the id once `model` is
   * present. Reaching for this as the DEFAULT way to select a model
   * forfeits the catalog's forward-compatibility — a pinned id stays
   * pinned until the caller updates it by hand, which is exactly what
   * `modelClass` exists to avoid for everyone without this specific
   * need.
   *
   * Acted on by `@verevoir/llm/anthropic`, `/vertex`, `/samba` and
   * `/mistral` on `chat`, `chatWithTools` and every call `chatWithToolLoop`
   * makes, and by `/deepseek` on `chat`. Each sends the id exactly as
   * given: it is not looked up in the catalogue, so a family name or other
   * alias is not resolved, and nothing checks that the provider serves it.
   * `/claude-cli` hands it to the CLI as `--model` on `chat` and
   * `chatWithToolLoop`. `@verevoir/llm/openai` and `/google` accept and
   * ignore it: they send their own id for the `modelClass`.
   */
  model?: string;
  /**
   * Optional hook invoked before each retry. Best-effort; the adapter
   * never lets a callback failure block the retry.
   */
  onRetry?: (info: ChatRetryInfo) => Promise<void>;
  /**
   * The most retries the library makes of a failed request: a whole number
   * from 0 to 3 (the number of waits in the retry policy), and 3 when left
   * out. N retries are made after the first N waits of the policy (5 seconds,
   * then 30, then 120), so 2 waits 5 seconds and then 30. It also caps the
   * retries made after a request timeout, which are made with no wait.
   *
   * This counts the library's own retries. The provider SDK's own
   * `maxRetries` stays 0 on every client this library builds.
   *
   * Any other value is refused with a `RangeError` naming the option, before
   * anything is sent. Acted on by `@verevoir/llm/anthropic`, `/vertex`,
   * `/openai`, `/deepseek`, `/samba`, `/mistral` and `/vertex-openai` on
   * `chat`, `chatWithTools` and every call `chatWithToolLoop` makes.
   * `@verevoir/llm/google` has a retry loop of its own: it accepts the option
   * and ignores it. `/claude-cli` makes no retries and ignores it.
   */
  maxRetries?: number;
  /** Optional hook invoked after a successful call with token usage. */
  onUsage?: (usage: TokenUsage) => Promise<void>;
  /**
   * Optional hook invoked LIVE during the call when the model emits
   * `report_progress`. When set, the adapter auto-injects the
   * `report_progress` tool into the request. With `stream: false` it is
   * invoked once the reply has arrived instead: see {@link ChatOptions.stream}.
   */
  onProgress?: (info: ProgressInfo) => Promise<void>;
  /**
   * Optional `AbortSignal` for cancelling the call. When the signal
   * is aborted, the adapter throws the signal's `reason` (or a
   * generic AbortError when none was provided). Checked between
   * loop iterations in `chatWithToolLoop` — an in-flight LLM call that
   * is not ended by the abort (below) completes and its tokens are
   * recorded, but no further iterations start once the signal is aborted.
   *
   * On the adapters that send through the `openai` SDK (`/openai`,
   * `/deepseek`, `/samba`, `/mistral`, `/vertex-openai`) or the
   * Anthropic SDK (`/anthropic`, `/vertex`) it is also checked before
   * every request and through every wait of the retry policy: an abort
   * ends a wait at once, and no retry is sent. On `/anthropic` and
   * `/vertex` a whole request (`stream: false`) is also handed the signal:
   * an abort ends that request in flight, and the call rejects with the
   * signal's `reason`; such a request records no usage, though the provider
   * may bill what it generated before the abort. A stream is not handed it,
   * and runs to its own end. On `/anthropic`, once the signal is aborted a
   * call that fails is not moved from the subscription token to the metered
   * key, whatever the failure's text: it rejects with the error that ended it,
   * the signal's `reason` or the request's own failure.
   *
   * The canonical use case: an `onUsage` hook that aborts the
   * controller when an aggregate budget is exceeded. The hook's own
   * throws are still swallowed by the adapter for back-compat;
   * abort is the supported escape hatch.
   */
  abortSignal?: AbortSignal;
}

/**
 * Why a reply stopped, in terms that hold across every provider. A closed
 * union: a caller can switch on it exhaustively. Each adapter maps its
 * provider's own word (kept as `stopReason`) to one of these.
 *
 * - `finished`: the model ended its reply of its own accord.
 * - `max_tokens`: the reply was cut off at the output-token limit.
 * - `tool_use`: the model stopped to call a tool.
 * - `stop_sequence`: the reply reached a stop sequence.
 * - `refused`: the provider stopped for a content or safety policy.
 * - `other`: any other word, an unknown one, or none.
 */
export type StopKind =
  'finished' | 'max_tokens' | 'tool_use' | 'stop_sequence' | 'refused' | 'other';

/** Result of a single LLM call via {@link chat}. */
export interface ChatReply {
  /** The assembled text content of the reply. */
  content: string;
  /** Token usage for the call. */
  usage: TokenUsage;
  /**
   * The provider's own word for why the reply stopped, as its adapter
   * reports it: `end_turn` on the Anthropic adapters, `stop` on the
   * Chat Completions ones, `STOP` on Google, the response `status` on
   * OpenAI. To branch on it across providers, read {@link stopKind}.
   */
  stopReason: string;
  /** Why the reply stopped, across providers — see {@link StopKind}. */
  stopKind: StopKind;
}

// ────────────────────────────────────────────────────────────────────
// Tool-calling
// ────────────────────────────────────────────────────────────────────

/** Definition of a tool the model can choose to invoke. */
export interface ToolDef {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, { type: string; description?: string }>;
    required?: string[];
  };
}

/** A single tool_use the model emitted in its reply. */
export interface ToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** Options for {@link chatWithTools}. */
export interface ChatWithToolsOptions extends ChatOptions {
  tools: ToolDef[];
}

/** Result of a single LLM call via {@link chatWithTools}. */
export interface ChatWithToolsResult {
  toolUses: ToolUse[];
  text: string;
  /** The provider's own word, as on {@link ChatReply.stopReason}. */
  stopReason: string;
  /** Why the reply stopped, across providers — see {@link StopKind}. */
  stopKind: StopKind;
  usage: TokenUsage;
}

// ────────────────────────────────────────────────────────────────────
// Multi-turn tool loop
// ────────────────────────────────────────────────────────────────────

/**
 * Caller-supplied function that executes a single tool_use the model
 * emitted, returning what the model will see as the matching
 * `tool_result`. A plain `string` behaves exactly as before this type
 * widened. Returning `ContentBlock[]` lets a tool hand back an
 * `image` or `document` (e.g. a screenshot, a generated PDF) instead
 * of text — `@verevoir/llm/anthropic` passes it through to the model
 * unchanged; an adapter that cannot carry the block throws {@link
 * UnsupportedContentBlockError} (via {@link collapseContentToText})
 * naming the provider and the block type, rather than silently
 * dropping it or stringifying it. Throw to indicate a tool FAILURE —
 * the loop will surface it to the model with `is_error: true` so the
 * model can react (apologise, try a different approach, etc.) rather
 * than crashing the entire conversation.
 */
export type ToolExecutor = (toolUse: ToolUse) => Promise<string | ContentBlock[]>;

/** Options for {@link chatWithToolLoop}. */
export interface ChatWithToolLoopOptions extends ChatWithToolsOptions {
  /** Runs each tool_use the model emits. Required. */
  executor: ToolExecutor;
  /**
   * Cap on tool-call iterations. The loop exits after this many
   * tool-using assistant turns regardless of whether the model would
   * have continued. Default 5 — generous for typical conversations
   * (each tool round costs a full LLM call + execution).
   */
  maxIterations?: number;
  /**
   * Optional hook fired after each iteration with a compact summary —
   * useful for narrating progress into a chat surface ("Looking up
   * issues...", "Reading file...").
   */
  onIteration?: (info: {
    iteration: number;
    toolUses: ToolUse[];
    stopReason: string;
  }) => Promise<void>;
}

/** Result of a multi-turn tool conversation. */
export interface ChatWithToolLoopResult {
  /** The model's final text response (after all tool iterations). */
  text: string;
  /** All tool_uses across every iteration of the loop, in order. */
  toolUses: ToolUse[];
  /** Per-tool-use, what the executor returned (or the error message as a
   * plain string) — {@link ContentBlock}[] only ever appears here on
   * `@verevoir/llm/anthropic`; every other adapter has already collapsed
   * it to text via {@link collapseContentToText} by this point, or thrown
   * {@link UnsupportedContentBlockError}. */
  toolResults: { toolUseId: string; content: string | ContentBlock[]; isError: boolean }[];
  /** How many model calls happened (1 = pure text, no tools used). */
  iterations: number;
  /** Aggregated usage across all iterations of the loop. */
  usage: TokenUsage;
}

// ────────────────────────────────────────────────────────────────────
// Accounting helpers
// ────────────────────────────────────────────────────────────────────

/**
 * Per-model rollup keyed by concrete model id. Produced by
 * {@link sumUsages}; consumed by display + cost helpers.
 *
 * `cacheRead` / `cacheWrite` are optional so older persisted rollups
 * (which carried only `in` / `out`) still parse — every helper coalesces
 * a missing cache field to 0. Keeping cache tokens *separate* from `in`
 * is what lets {@link estimateCostUSD} price them at their real rates
 * (a cache read is ~0.1× the input rate) instead of burying them in the
 * standard input figure.
 */
export type PerModelUsage = Record<
  string,
  { in: number; out: number; cacheRead?: number; cacheWrite?: number }
>;

/**
 * Parse a JSON-serialised {@link PerModelUsage} produced by a previous
 * call, returning an empty rollup on malformed/empty input.
 */
export function parseUsage(json: string): PerModelUsage {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as PerModelUsage;
    }
  } catch {
    // Malformed JSON — treat as empty.
  }
  return {};
}

/**
 * Sum multiple {@link PerModelUsage} rollups into one. Output entries
 * always carry all four counters (a missing input field counts as 0).
 */
export function sumUsages(usages: PerModelUsage[]): PerModelUsage {
  const out: PerModelUsage = {};
  for (const u of usages) {
    for (const [model, vals] of Object.entries(u)) {
      const existing = out[model] ?? { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 };
      existing.in += vals.in;
      existing.out += vals.out;
      existing.cacheRead = (existing.cacheRead ?? 0) + (vals.cacheRead ?? 0);
      existing.cacheWrite = (existing.cacheWrite ?? 0) + (vals.cacheWrite ?? 0);
      out[model] = existing;
    }
  }
  return out;
}

/**
 * Total tokens across all models in a rollup — input + output + cache
 * read + cache write, all at face value. This is the right figure for a
 * runaway-loop budget guard: a cache *read* costs less in dollars but is
 * still a token the model had to process.
 */
export function totalTokens(usage: PerModelUsage): number {
  let total = 0;
  for (const v of Object.values(usage)) {
    total += v.in + v.out + (v.cacheRead ?? 0) + (v.cacheWrite ?? 0);
  }
  return total;
}

/**
 * Compact token total — `123`, `12.3k`, `12k`, `1.2M`. Drops trailing
 * `.0` so round numbers don't look gawky.
 */
export function formatTokensCompact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/**
 * Per-model USD rates per million tokens:
 * `[input, output, cacheRead?, cacheWrite?]`. The cache entries are
 * optional; when an adapter omits them {@link estimateCostUSD} falls
 * back to the Anthropic-standard multipliers (cache read 0.1×, cache
 * write 1.25× of the input rate). Existing two-element tables stay
 * valid.
 *
 * @deprecated Part of the old static-rates cost API. Use
 * `createPriceBook(...)` / `book.costOf(...)` (see `src/pricing.ts`),
 * which prices from LiteLLM's live table (the bundled snapshot as
 * fallback) and reports an unmatched model as `unpriced` rather than
 * `0`. Kept, unchanged, while the 5 provider adapters still call
 * `estimateCostUSD`.
 */
export type RateTuple = readonly [number, number, number?, number?];

/**
 * Per-model rate table — `model id → RateTuple`.
 * @deprecated Part of the old static-rates cost API — use
 * `createPriceBook(...)` / `book.costOf(...)` instead.
 */
export type RatesTable = Readonly<Record<string, RateTuple>>;

/** Default cache-rate multipliers (Anthropic standard) applied when a
 * rate tuple doesn't carry explicit cache rates. */
const CACHE_READ_MULTIPLIER = 0.1;
const CACHE_WRITE_MULTIPLIER = 1.25;

/**
 * Estimate the USD cost of a per-model rollup against an adapter's rate
 * table. Input + output price at the table's standard rates; cache reads
 * and cache writes price at their own rates — either the explicit 3rd /
 * 4th rate-tuple entries, or the Anthropic-standard fallbacks (read
 * 0.1×, write 1.25× of input). Pricing cache tokens separately is what
 * makes prompt-cache savings *visible* in the estimate, rather than
 * hidden behind a worst-case full-input-rate treatment.
 *
 * Unknown models contribute 0 to the total — the caller can detect
 * coverage gaps by checking that every model in the rollup is in the
 * rates table.
 *
 * @deprecated Static per-adapter rate tables, silent on an unknown model
 * (contributes `0`, never surfaced as missing). Use
 * `createPriceBook(...)` / `book.costOf(...)` instead (see
 * `src/pricing.ts`) — it prices from LiteLLM's live table (the bundled
 * snapshot as fallback) and reports an unmatched model as `unpriced`.
 * Kept, unchanged, for now: all 5 provider adapters still call this.
 * Decision recorded in the PR body ("Decision: two cost APIs") and the
 * 0.33.0 CHANGELOG entry.
 */
export function estimateCostUSD(usage: PerModelUsage, rates: RatesTable): number {
  let total = 0;
  for (const [model, v] of Object.entries(usage)) {
    // Exact id first (cheapest), then the family catalog — so a new, unseen
    // version of a known family still prices instead of silently zeroing.
    // Genuinely unknown ids still contribute 0 (see `uncoveredModels` for the
    // loud surface).
    const rate = rates[model] ?? catalogEntryFor(model)?.rates;
    if (!rate) continue;
    const inputRate = rate[0];
    const outputRate = rate[1];
    const cacheReadRate = rate[2] ?? inputRate * CACHE_READ_MULTIPLIER;
    const cacheWriteRate = rate[3] ?? inputRate * CACHE_WRITE_MULTIPLIER;
    total +=
      (v.in * inputRate +
        v.out * outputRate +
        (v.cacheRead ?? 0) * cacheReadRate +
        (v.cacheWrite ?? 0) * cacheWriteRate) /
      1_000_000;
  }
  return total;
}

/**
 * Friendly label registry for known model ids. Adapters merge their
 * known models into this map; consumers can register their own
 * additions. Falls back to the bare id for unknown models so we don't
 * silently swallow them.
 */
const MODEL_LABELS: Record<string, string> = {};

/** Register friendly labels for the given model ids. Idempotent. */
export function registerModelLabels(labels: Record<string, string>): void {
  Object.assign(MODEL_LABELS, labels);
}

/** Display label for a model id, falling back to the catalog's family label
 * (so a new, unregistered version of a known family still labels sensibly)
 * and finally to the bare id. */
export function modelLabel(id: string): string {
  return MODEL_LABELS[id] ?? catalogEntryFor(id)?.label ?? id;
}

// ────────────────────────────────────────────────────────────────────
// Model identity — decisions key on provider/family, never on version
// ────────────────────────────────────────────────────────────────────

/**
 * A version-free model identity — `{ provider, family }`, e.g.
 * `{ anthropic, haiku }`. This is the **decision key**: routing, tier pools,
 * and pricing branch on it, never on the exact versioned id. The concrete
 * version (`claude-haiku-4-5-20251001`) is reporting metadata only.
 */
export interface ModelIdentity {
  provider: string;
  family: string;
}

/**
 * A catalog entry — the single source of truth for one model family. An
 * adapter registers its families once (via {@link registerModelCatalog}) and
 * derives its `models` / `rates` / labels from the same entries, so a version
 * bump is a one-line `currentId` change rather than edits rippling across
 * three hand-maintained tables.
 */
export interface ModelCatalogEntry {
  /** Provider id, e.g. `anthropic`. */
  provider: string;
  /** Decision-key family, e.g. `opus` | `sonnet` | `haiku`. */
  family: string;
  /** The concrete versioned id used for the actual API call + reporting. */
  currentId: string;
  /** Pricing at the family level (version-stable). */
  rates: RateTuple;
  /** Display label, e.g. `Haiku`. */
  label: string;
  /** Which model-class this family serves, if the adapter routes by class. */
  modelClass?: ModelClass;
  /** Older / alternate exact ids that also normalise to this family, so
   * historical usage still prices and labels. */
  aliases?: string[];
  /** Id prefixes that resolve **forward** to this family — a new, unseen
   * version of a known family (e.g. `claude-haiku-…`) still normalises
   * rather than dropping to "unknown". */
  prefixes?: string[];
}

const MODEL_CATALOG: ModelCatalogEntry[] = [];

/**
 * Register model families into the catalog. Idempotent per `provider/family`
 * (re-registering replaces). Also registers each entry's `currentId` and
 * `aliases` as labels, so the existing {@link modelLabel} path keeps working
 * without a separate {@link registerModelLabels} call.
 */
export function registerModelCatalog(entries: ModelCatalogEntry[]): void {
  for (const e of entries) {
    const i = MODEL_CATALOG.findIndex((x) => x.provider === e.provider && x.family === e.family);
    if (i >= 0) MODEL_CATALOG[i] = e;
    else MODEL_CATALOG.push(e);
    registerModelLabels({ [e.currentId]: e.label });
    for (const alias of e.aliases ?? []) registerModelLabels({ [alias]: e.label });
  }
}

/**
 * Normalise a concrete model id to its `{ provider, family }`, or `null` when
 * no registered family claims it (the **loud-on-miss** signal: callers should
 * surface a null rather than silently mis-route). Match order: exact
 * `currentId`, exact `alias`, then `prefix` — the prefix pass is what lets a
 * brand-new version of a known family resolve forward instead of falling off.
 */
export function normalizeModelId(id: string): ModelIdentity | null {
  for (const e of MODEL_CATALOG) {
    if (e.currentId === id || e.aliases?.includes(id)) {
      return { provider: e.provider, family: e.family };
    }
  }
  for (const e of MODEL_CATALOG) {
    if (e.prefixes?.some((p) => id.startsWith(p))) {
      return { provider: e.provider, family: e.family };
    }
  }
  return null;
}

/**
 * The catalog entry a concrete id normalises to, or `null`.
 * @deprecated Part of the old static-rates cost API (used by
 * `estimateCostUSD` / `uncoveredModels`). Use `createPriceBook(...)` /
 * `book.costOf(...)` instead.
 */
export function catalogEntryFor(id: string): ModelCatalogEntry | null {
  const ident = normalizeModelId(id);
  if (!ident) return null;
  return (
    MODEL_CATALOG.find((e) => e.provider === ident.provider && e.family === ident.family) ?? null
  );
}

/**
 * The model ids in a usage rollup that price to nothing — neither in the
 * supplied `rates` table nor resolvable via the catalog. This is the **loud**
 * surface for "we billed something we can't price": a cost display should warn
 * on a non-empty result rather than quietly showing an under-count. Distinct
 * from {@link estimateCostUSD}, which stays silent (back-compat) and treats an
 * uncovered model as $0.
 *
 * @deprecated Part of the old static-rates cost API. `createPriceBook(...)`
 * / `book.costOf(...)` makes this unnecessary: an unmatched model there is
 * always `unpriced`, so there's no silent-zero case left to surface.
 */
export function uncoveredModels(usage: PerModelUsage, rates: RatesTable = {}): string[] {
  return Object.keys(usage).filter((model) => !rates[model] && !catalogEntryFor(model)?.rates);
}

// ── Provider base-URL override (STDIO-375) ──────────────────────────────────

/**
 * Resolve a client base URL: the `<PROVIDER>_BASE_URL` env override when set
 * (and non-empty), else the provider's `fallback` (or `undefined` to use the
 * SDK default). Lets any provider be pointed at a gateway, proxy, regional, or
 * self-hosted endpoint without a code change — keyed by provider/endpoint, the
 * same convention as `<PROVIDER>_API_KEY`.
 */
export function resolveBaseUrl(envVar?: string, fallback?: string): string | undefined {
  const override = envVar ? process.env[envVar]?.trim() : undefined;
  return override || fallback;
}

/**
 * A placeholder API key for a keyless LOCAL endpoint. When a provider's base-URL
 * override is set but its API key is blank, the endpoint is presumed local — LM
 * Studio / Ollama / vLLM expose OpenAI-compatible servers that need no key, yet
 * the SDK still wants a non-empty string. Returns `undefined` when no base-URL
 * override is set, so a missing key against the *canonical* endpoint still errors
 * loudly rather than silently building an unauthenticated client.
 */
export function localEndpointKey(baseUrlEnv?: string): string | undefined {
  return baseUrlEnv && process.env[baseUrlEnv]?.trim() ? 'not-needed' : undefined;
}

// ── Provider connection registry + model→provider routing (STDIO-374) ───────
// The catalog above advertises which families each provider serves; this
// registry records how to *connect* to a provider (its key + base-URL envs), so
// routing can ask "is this provider actually configured?". Each adapter
// registers its connection at module load, beside registerModelCatalog — so, as
// with the catalog, routing only sees providers whose subpath has been imported.

/** How to connect to a provider: the envs that hold its credential + endpoint. */
export interface ProviderConnection {
  provider: string;
  /** Env var holding the API key (e.g. `SAMBA_NOVA_API_KEY`). */
  apiKeyEnv: string;
  /**
   * Additional env vars whose presence ALSO makes this provider usable — a
   * credential that is not the API key but authenticates just as well. Anthropic
   * declares `CLAUDE_CODE_OAUTH_TOKEN` here: the adapter prefers that token over
   * the metered key, so a caller holding only the subscription token has a
   * perfectly usable provider. Without this, {@link isProviderConfigured} would
   * look only at `apiKeyEnv`, report the provider unconfigured, and routing would
   * refuse to pick it — even though every call would have succeeded. The credential
   * CHECK must recognise every credential the CALL path accepts, or the two
   * disagree and the caller is told to set a key it does not need.
   */
  altKeyEnvs?: readonly string[];
  /** Env var that overrides the base URL (e.g. `SAMBA_NOVA_BASE_URL`), if any. */
  baseUrlEnv?: string;
  /**
   * The provider's default OpenAI-compatible base URL, for a raw caller (a
   * delegate worker) that drives the endpoint directly rather than via the SDK.
   * Set for the OpenAI-compatible providers (OpenAI, DeepSeek, SambaNova,
   * Mistral); omitted for SDK-only providers (Anthropic, Gemini) — which a raw
   * OpenAI-compatible caller cannot drive, so they resolve to no connection.
   */
  defaultBaseUrl?: string;
  /**
   * Whether a base-URL override **without a key** makes this provider usable —
   * true only for the generic OpenAI-compatible client pointed at a keyless
   * LOCAL server (LM Studio / Ollama / vLLM). Hosted providers (Anthropic,
   * Gemini, SambaNova, Mistral, DeepSeek) always need a key, so a base-URL
   * override alone (a regional/proxy endpoint) does NOT make them usable.
   * Default false.
   */
  keylessCapable?: boolean;
}

const PROVIDER_CONNECTIONS: Record<string, ProviderConnection> = {};

/** Register how to connect to a provider. Idempotent per provider. */
export function registerProviderConnection(c: ProviderConnection): void {
  PROVIDER_CONNECTIONS[c.provider] = c;
}

/** The registered connection for a provider, or `undefined`. */
export function providerConnection(provider: string): ProviderConnection | undefined {
  return PROVIDER_CONNECTIONS[provider];
}

/**
 * Whether a provider is usable right now: its API key is set, one of its
 * alternative credentials ({@link ProviderConnection.altKeyEnvs} — e.g.
 * Anthropic's `CLAUDE_CODE_OAUTH_TOKEN`) is set, or a base-URL override points it
 * at a keyless local endpoint. Routing must never pick an endpoint with no
 * credential — but it must equally never refuse one that HAS a credential the
 * call path accepts, which is why the alt keys are consulted here.
 */
export function isProviderConfigured(provider: string): boolean {
  const c = PROVIDER_CONNECTIONS[provider];
  if (!c) return false;
  if (process.env[c.apiKeyEnv]?.trim()) return true;
  if (c.altKeyEnvs?.some((env) => process.env[env]?.trim())) return true;
  // Only a keyless-capable provider (the generic OpenAI-compatible client) is
  // usable on a base-URL override alone — a hosted provider still needs its key.
  return !!(c.keylessCapable && c.baseUrlEnv && process.env[c.baseUrlEnv]?.trim());
}

/** The providers that are configured right now (have a usable connection). */
export function configuredProviders(): string[] {
  return Object.keys(PROVIDER_CONNECTIONS).filter(isProviderConfigured);
}

/** Every catalog entry serving a family, across providers — the inverse of the
 * per-provider catalog. Empty when no registered provider serves it. */
export function providersForFamily(family: string): ModelCatalogEntry[] {
  return MODEL_CATALOG.filter((e) => e.family === family);
}

/** How to pick when several providers serve the same model. */
export interface ResolveModelOptions {
  /** Restrict to one family (e.g. `deepseek-v3`). */
  family?: string;
  /** Restrict to one class (reasoning / drafting / extraction). */
  modelClass?: ModelClass;
  /** Only consider providers configured right now. Default true. */
  configuredOnly?: boolean;
  /** Provider priority — earlier wins; overrides cheapest. */
  prefer?: string[];
}

/**
 * Resolve a desired model — by family and/or class — to a concrete catalog
 * entry, across all providers. This is what lets "I want DeepSeek-V3" pick
 * deepseek.com *or* SambaNova by policy, rather than the caller knowing which
 * providers serve it. Policy: a `prefer` provider order if given, else cheapest
 * by input rate; configured providers only unless told otherwise. Returns
 * `null` when nothing matches (loud-on-miss, like {@link normalizeModelId}).
 */
export function resolveModel(opts: ResolveModelOptions = {}): ModelCatalogEntry | null {
  const { family, modelClass, configuredOnly = true, prefer } = opts;
  let candidates = MODEL_CATALOG.filter(
    (e) =>
      (family === undefined || e.family === family) &&
      (modelClass === undefined || e.modelClass === modelClass)
  );
  if (configuredOnly) candidates = candidates.filter((e) => isProviderConfigured(e.provider));
  if (candidates.length === 0) return null;
  const prefRank = (e: ModelCatalogEntry): number => {
    const i = prefer ? prefer.indexOf(e.provider) : -1;
    return i >= 0 ? i : Number.MAX_SAFE_INTEGER;
  };
  const price = (e: ModelCatalogEntry): number => (e.rates ? e.rates[0] : Number.MAX_SAFE_INTEGER);
  return candidates.slice().sort((a, b) => prefRank(a) - prefRank(b) || price(a) - price(b))[0];
}

/**
 * Resolve a loose human term ("deepseek") OR an exact family/id to a catalog
 * entry, across providers — so config can name a model by family, not a pinned
 * version. Matches the term (case-insensitive) against family, currentId, label,
 * and prefixes; exact family/id wins over a substring, then `prefer` order, then
 * cheapest, then newest id. Configured providers only unless told otherwise.
 * Null on no match (loud-on-miss, like {@link normalizeModelId}).
 *
 * IT REFUSES A VERSION IT CANNOT SERVE, rather than resolving to a neighbour.
 * This is SELECTION — every caller takes `entry.currentId` and calls it — and
 * selection and normalisation want opposite rules from the same `prefixes`
 * field. Normalising is backward-looking: an id that was *already used* must
 * still price and label, so `claude-opus-9-1` arriving in a usage report should
 * fall to the opus family rather than "unknown", and {@link modelLabel} matches
 * forward for exactly that reason. Selecting is forward-looking: `claude-opus-6`
 * asked *for* is a request the catalog cannot fill, and answering it with
 * `claude-opus-5` runs a different model with no symptom at all — not a
 * warning, not a slower answer, just a different mind doing the work while
 * every log says otherwise.
 *
 * So a term carrying a version the catalog does not hold is null — including a
 * PARTIAL one: `claude-opus-4` is refused while `claude-opus-4-8` resolves (as a
 * superseded alias), because 4 is not 4-8 and answering it with 4-8 is the same
 * substitution one digit smaller. A term naming no version is unaffected:
 * "opus", "claude" and
 * the bare prefix `claude-opus-` all ask for a class and get the current member
 * of it, which is the naming to prefer and the only one that stays true across
 * a release.
 */
export function resolveModelByTerm(
  term: string,
  opts: Omit<ResolveModelOptions, 'family'> = {}
): ModelCatalogEntry | null {
  const lc = term.trim().toLowerCase();
  if (!lc) return null;
  const vouchedForByName = (e: ModelCatalogEntry): boolean =>
    e.family.toLowerCase() === lc ||
    e.currentId.toLowerCase() === lc ||
    e.label?.toLowerCase() === lc ||
    (e.aliases?.some((a) => a.toLowerCase() === lc) ?? false);
  const extendsAKnownPrefix = (e: ModelCatalogEntry): boolean =>
    e.prefixes?.some((p) => lc.startsWith(p.toLowerCase()) && lc !== p.toLowerCase()) ?? false;
  const namesAVersionWeDoNotHave =
    !MODEL_CATALOG.some(vouchedForByName) && MODEL_CATALOG.some(extendsAKnownPrefix);
  if (namesAVersionWeDoNotHave) return null;
  const matches = (e: ModelCatalogEntry): boolean =>
    e.family.toLowerCase().includes(lc) ||
    e.currentId.toLowerCase().includes(lc) ||
    (e.label?.toLowerCase().includes(lc) ?? false) ||
    (e.prefixes?.some((p) => p.toLowerCase().startsWith(lc) || lc.startsWith(p.toLowerCase())) ??
      false);
  const { modelClass, configuredOnly = true, prefer } = opts;
  let candidates = MODEL_CATALOG.filter(
    (e) => matches(e) && (modelClass === undefined || e.modelClass === modelClass)
  );
  if (configuredOnly) candidates = candidates.filter((e) => isProviderConfigured(e.provider));
  if (candidates.length === 0) return null;
  const exactRank = (e: ModelCatalogEntry): number =>
    e.family.toLowerCase() === lc || e.currentId.toLowerCase() === lc ? 0 : 1;
  const prefRank = (e: ModelCatalogEntry): number => {
    const i = prefer ? prefer.indexOf(e.provider) : -1;
    return i >= 0 ? i : Number.MAX_SAFE_INTEGER;
  };
  const price = (e: ModelCatalogEntry): number => (e.rates ? e.rates[0] : Number.MAX_SAFE_INTEGER);
  return candidates
    .slice()
    .sort(
      (a, b) =>
        exactRank(a) - exactRank(b) ||
        prefRank(a) - prefRank(b) ||
        price(a) - price(b) ||
        b.currentId.localeCompare(a.currentId, undefined, { numeric: true })
    )[0];
}

/** A usable OpenAI-compatible connection for a resolved model — everything a
 * raw caller (a delegate worker, a per-tier model slot) needs to make the call,
 * without importing the provider's SDK. */
export interface ModelConnection {
  provider: string;
  /** The concrete current model id (e.g. `DeepSeek-V3.2`). */
  modelId: string;
  /** The OpenAI-compatible base URL (env override, else the provider default). */
  baseUrl: string;
  /** The API key from env, a local placeholder, or null. */
  apiKey: string | null;
}

/**
 * Resolve a term ("deepseek", or an exact id) to a usable OpenAI-compatible
 * connection: provider + concrete model id + endpoint + key, read from the
 * registered connection + env. This is what lets a config name a model by
 * family and have it bind to a real endpoint at resolve time. Null when nothing
 * matches, the provider isn't configured, or it has no OpenAI-compatible
 * endpoint (Anthropic / Gemini are SDK-only and can't be driven raw).
 */
export function modelConnection(
  term: string,
  opts: Omit<ResolveModelOptions, 'family'> = {}
): ModelConnection | null {
  const entry = resolveModelByTerm(term, opts);
  if (!entry) return null;
  const conn = PROVIDER_CONNECTIONS[entry.provider];
  if (!conn) return null;
  const baseUrl = resolveBaseUrl(conn.baseUrlEnv, conn.defaultBaseUrl);
  if (!baseUrl) return null; // SDK-only provider — no raw endpoint
  const apiKey = process.env[conn.apiKeyEnv]?.trim() || localEndpointKey(conn.baseUrlEnv) || null;
  return { provider: entry.provider, modelId: entry.currentId, baseUrl, apiKey };
}
