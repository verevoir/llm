/**
 * @verevoir/llm/google — Google Gemini SDK adapter.
 *
 * Wraps `@google/genai` in the provider-agnostic surface defined in the
 * core. Importing this subpath requires `@google/genai` as a peer
 * dependency on the consumer.
 *
 * v0.4.0 ships `chat()` only — single-shot text generation. The
 * materialiser-style paths (review-repo, doc-piece, conversation-doc)
 * use just this. `chatWithTools()` and `chatWithToolLoop()` follow in
 * a subsequent release.
 *
 * `ChatOptions.maxRetries` is accepted and ignored: this adapter has a retry
 * loop of its own, not the shared policy's.
 */

import { GoogleGenAI } from '@google/genai';
import { fireUsageHook } from '../audit-hook.js';
import {
  GEN_AI_PROVIDER_GCP_GEMINI,
  GEN_AI_PROVIDER_GCP_VERTEX_AI,
  withGenAISpan,
  type GenAISpanOutcome,
} from '../otel.js';
import { collapseContentToText, EmptyResponseError } from '../index.js';
import {
  type ChatOptions,
  type ChatReply,
  type ChatRetryInfo,
  type ChatWithToolLoopOptions,
  type ChatWithToolLoopResult,
  type ChatWithToolsOptions,
  type ChatWithToolsResult,
  type ModelClass,
  type RatesTable,
  type StopKind,
  type ToolDef,
  type ToolUse,
  type TokenUsage,
  registerModelLabels,
  registerProviderConnection,
  resolveBaseUrl,
} from '../index.js';

// ────────────────────────────────────────────────────────────────────
// Public model table
// ────────────────────────────────────────────────────────────────────

/** Provider id reported on every {@link TokenUsage} this adapter returns. */
export const PROVIDER = 'google';

/**
 * Concrete model id per {@link ModelClass}. Reasoning maps to the
 * most-capable Pro tier; extraction maps to Flash, which Google
 * positions for fast/cheap structured tasks.
 *
 * As of 2026-05-20 we use 2.5-family identifiers (current general
 * availability); upgrades happen here only, no ripple through callers.
 */
export const models: Readonly<Record<ModelClass, string>> = {
  reasoning: 'gemini-2.5-pro',
  // No distinct mid tier on Gemini today — drafting resolves up to the
  // reasoning model (the tier fallback ladder, frozen statically).
  drafting: 'gemini-2.5-pro',
  extraction: 'gemini-2.5-flash',
};

/**
 * Per-model pricing (USD per million tokens) — Google-published rates
 * as of 2026-05-20.
 *
 * **Worst-case approach:** same convention as the Anthropic adapter —
 * cached input is billed cheaper than standard but the rate-tuple
 * here is the standard input rate, so pricing via this table is an
 * upper bound. Refresh this table when Google publishes new
 * pricing.
 *
 * Each rate-tuple is `[input_per_million_USD, output_per_million_USD]`.
 *
 * @deprecated Part of the old static-rates cost API. Use
 * `createPriceBook(...)` / `book.costOf(...)` instead (see `src/pricing.ts`)
 * — it prices from LiteLLM's live table (the bundled snapshot as fallback)
 * and reports an unmatched model as `unpriced` rather than `0`.
 */
export const rates: RatesTable = {
  'gemini-2.5-pro': [1.25, 10],
  'gemini-2.5-flash': [0.3, 2.5],
} as const;

// Register friendly labels for our models so the core's `modelLabel`
// helper returns "Gemini Pro" / "Gemini Flash" without the consumer
// wiring them manually. Import side-effect; idempotent.
registerModelLabels({
  'gemini-2.5-pro': 'Gemini Pro',
  'gemini-2.5-flash': 'Gemini Flash',
});

// ────────────────────────────────────────────────────────────────────
// Internal
// ────────────────────────────────────────────────────────────────────

registerProviderConnection({
  provider: PROVIDER,
  apiKeyEnv: 'GEMINI_API_KEY',
  baseUrlEnv: 'GEMINI_BASE_URL',
});

let defaultClient: GoogleGenAI | null = null;

function getDefaultClient(): GoogleGenAI {
  if (defaultClient) return defaultClient;
  const apiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    throw new Error(
      'Neither GEMINI_API_KEY nor GOOGLE_API_KEY is set and no per-call apiKey was passed.'
    );
  }
  const baseUrl = resolveBaseUrl('GEMINI_BASE_URL') ?? resolveBaseUrl('GOOGLE_BASE_URL');
  defaultClient = new GoogleGenAI({ apiKey, ...(baseUrl ? { httpOptions: { baseUrl } } : {}) });
  return defaultClient;
}

function getClient(apiKey: string | null): GoogleGenAI {
  if (apiKey) {
    const baseUrl = resolveBaseUrl('GEMINI_BASE_URL') ?? resolveBaseUrl('GOOGLE_BASE_URL');
    return new GoogleGenAI({ apiKey, ...(baseUrl ? { httpOptions: { baseUrl } } : {}) });
  }
  return getDefaultClient();
}

/** The span's `gen_ai.provider.name` for a call on `client`: `gcp.vertex_ai`
 * when its `vertexai` is true, as the SDK decides from its options and
 * environment, else `gcp.gemini`. */
function spanProviderOf(client: GoogleGenAI): string {
  return client.vertexai ? GEN_AI_PROVIDER_GCP_VERTEX_AI : GEN_AI_PROVIDER_GCP_GEMINI;
}

interface RawResult {
  text: string;
  rawUsage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
  };
  finishReason: string;
  hasFunctionCalls: boolean;
}

/** Gemini `FinishReason` words, as `@google/genai` 2.21.0 declares them. A
 * word not listed falls to `other`. */
const FINISH_REASON_KINDS: Readonly<Record<string, StopKind>> = {
  STOP: 'finished',
  MAX_TOKENS: 'max_tokens',
  SAFETY: 'refused',
  RECITATION: 'refused',
  BLOCKLIST: 'refused',
  PROHIBITED_CONTENT: 'refused',
  SPII: 'refused',
  IMAGE_SAFETY: 'refused',
  LANGUAGE: 'other',
  OTHER: 'other',
  MALFORMED_FUNCTION_CALL: 'other',
  UNEXPECTED_TOOL_CALL: 'other',
  TOO_MANY_TOOL_CALLS: 'other',
  FINISH_REASON_UNSPECIFIED: 'other',
};

/** The {@link StopKind} for a Gemini `finishReason`. Gemini ends a turn that
 * calls a function with `STOP`, so `STOP` with function calls is `tool_use`.
 * Never throws. */
function googleStopKind(finishReason: string, hasFunctionCalls: boolean): StopKind {
  if (finishReason === 'STOP' && hasFunctionCalls) return 'tool_use';
  return Object.hasOwn(FINISH_REASON_KINDS, finishReason)
    ? FINISH_REASON_KINDS[finishReason]
    : 'other';
}

async function callGenerateContent(
  client: GoogleGenAI,
  modelId: string,
  systemPrompt: string,
  turns: ChatOptions['turns']
): Promise<RawResult> {
  return withGenAISpan({ provider: spanProviderOf(client), requestModel: modelId }, async () => {
    // Gemini doesn't use a separate `messages` channel; we feed turns
    // as a `contents` array of {role, parts}. User and model alternate;
    // 'assistant' in our surface maps to 'model' in Gemini.
    const contents = turns.map((t) => ({
      role: t.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: collapseContentToText('google', t.content) }],
    }));

    const response = await client.models.generateContent({
      model: modelId,
      contents,
      config: {
        systemInstruction: systemPrompt,
      },
    });

    const text = response.text ?? '';
    const u = response.usageMetadata ?? {};
    const candidates = response.candidates ?? [];
    const finishReason = candidates[0]?.finishReason ?? '';

    const result: RawResult = {
      text,
      rawUsage: {
        inputTokens: u.promptTokenCount ?? 0,
        outputTokens: u.candidatesTokenCount ?? 0,
        cachedInputTokens: u.cachedContentTokenCount ?? 0,
      },
      finishReason: String(finishReason),
      hasFunctionCalls: (response.functionCalls ?? []).length > 0,
    };

    return {
      result,
      // responseModel/responseId/provider-request-id are left undefined: the
      // `@google/genai` response shape this adapter reads doesn't carry a
      // documented equivalent the way the Anthropic/OpenAI SDKs do, so
      // guessing a field name here would risk reporting the wrong thing
      // rather than reporting nothing — see this field's own "undefined
      // when absent" contract.
      outcome: spanUsageOf(u),
    };
  });
}

/** The span's usage counts: the provider's own values, not `rawUsage`'s
 * zero-filled ones, so a count `usageMetadata` didn't carry leaves its
 * attribute unset and a 0 it did carry is a 0. */
function spanUsageOf(u: {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
}): GenAISpanOutcome {
  return {
    inputTokens: u.promptTokenCount ?? undefined,
    outputTokens: u.candidatesTokenCount ?? undefined,
    cacheReadInputTokens: u.cachedContentTokenCount ?? undefined,
  };
}

// Retried here, by this adapter's own loop, on the same waits as the library's
// retry policy: 3 retries (~2 min total). The reason strings name Google, so a
// caller narrating a retry can tell which provider is unavailable.
const RETRY_BACKOFFS_MS = [
  5_000, //   5 sec
  30_000, //  30 sec
  120_000, // 2 min
];

async function callWithRetries<T>(
  call: () => Promise<T>,
  onRetry?: (info: ChatRetryInfo) => Promise<void>
): Promise<T> {
  for (let i = 0; i <= RETRY_BACKOFFS_MS.length; i++) {
    try {
      return await call();
    } catch (err) {
      const reason = retriableReason(err);
      if (!reason) throw err;
      if (i === RETRY_BACKOFFS_MS.length) throw err;
      const delayMs = RETRY_BACKOFFS_MS[i];
      if (onRetry) {
        try {
          await onRetry({
            attempt: i + 1,
            maxAttempts: RETRY_BACKOFFS_MS.length,
            delayMs,
            reason,
          });
        } catch (notifyErr) {
          console.warn('callWithRetries: onRetry callback threw', notifyErr);
        }
      }
      await delay(delayMs);
    }
  }
  throw new Error('callWithRetries: exited loop without return or throw');
}

function retriableReason(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const candidate = err as { status?: number; message?: string };
  const status = candidate.status;
  const message = typeof candidate.message === 'string' ? candidate.message : '';
  if (status === 503 || /\b503\b|service[_ ]unavailable/i.test(message)) {
    return 'Google service unavailable (503)';
  }
  if (status === 500 || /\b500\b|internal_server_error/i.test(message)) {
    return 'Google internal error (500)';
  }
  if (status === 429 || /\b429\b|rate[_ ]limit|RESOURCE_EXHAUSTED/i.test(message)) {
    return 'Google rate-limited (429)';
  }
  if (/UNAVAILABLE|DEADLINE_EXCEEDED/i.test(message)) {
    return 'Google transient error (gRPC)';
  }
  return null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shapeUsage(raw: RawResult['rawUsage'], direction: ModelClass): TokenUsage {
  return {
    provider: PROVIDER,
    model: models[direction],
    direction,
    // This adapter has exactly one credential mechanism (GEMINI_API_KEY /
    // GOOGLE_API_KEY, or a per-call key) — there is no second route to
    // distinguish, so this is a constant rather than a computed value. See
    // CredentialRoute.
    route: 'api-key',
    // Worst-case treatment: charge cached input at the standard rate.
    // Matches the Anthropic adapter's convention.
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: raw.cachedInputTokens,
  };
}

/** Throw the AbortSignal's reason (or a generic AbortError) when
 * the signal is aborted. No-op when no signal is provided or the
 * signal has not been aborted. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  if (signal.reason !== undefined) throw new Error(String(signal.reason));
  throw new DOMException('Aborted', 'AbortError');
}

// ────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────

/**
 * Single-shot text generation via the Gemini API. Same surface as the
 * Anthropic adapter's `chat()`: pass turns + systemPrompt, get
 * `{ content, usage, stopReason }` back. Retry on transient errors
 * with caller-visible narration via `onRetry`.
 *
 * Not yet supported in this adapter (planned follow-up): live progress
 * narration via `onProgress` (Gemini's streaming + tool semantics need
 * a different shape from Anthropic's report_progress pattern).
 */
export async function chat(options: ChatOptions): Promise<ChatReply> {
  if (options.turns.length === 0) {
    throw new Error('google.chat() requires at least one turn');
  }
  throwIfAborted(options.abortSignal);
  const modelClass: ModelClass = options.modelClass ?? 'reasoning';
  const client = getClient(options.apiKey ?? null);
  const modelId = models[modelClass];

  const raw = await callWithRetries(
    () => callGenerateContent(client, modelId, options.systemPrompt, options.turns),
    options.onRetry
  );

  if (raw.finishReason && raw.finishReason !== 'STOP') {
    console.warn(
      `google.chat: response finish_reason=${raw.finishReason} (model=${modelId}, output_tokens=${raw.rawUsage.outputTokens})`
    );
  }

  const usage = shapeUsage(raw.rawUsage, modelClass);
  await fireUsageHook(options.onUsage, usage, 'google.chat');

  const stopKind = googleStopKind(raw.finishReason, raw.hasFunctionCalls);
  if (!raw.text) {
    throw new EmptyResponseError(
      `google.chat: response had no text content (finish_reason=${raw.finishReason})`,
      { stopReason: raw.finishReason, stopKind }
    );
  }

  return {
    content: raw.text,
    usage,
    stopReason: raw.finishReason,
    stopKind,
  };
}

// ────────────────────────────────────────────────────────────────────
// Tool calling (STDIO-342)
// ────────────────────────────────────────────────────────────────────
//
// Gemini's function calling: declare functions in `config.tools`, read
// `response.functionCalls` back, and feed results in as `functionResponse`
// parts. Schema `type` is an uppercase `Type` enum (STRING / OBJECT / …), so we
// uppercase our JSON-schema types.

type GeminiContent = { role: string; parts: unknown[] };

/** Convert a JSON-schema-ish object to Gemini's Schema shape (uppercase types). */
function toGeminiSchema(s: unknown): unknown {
  if (!s || typeof s !== 'object') return s;
  const src = s as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };
  if (typeof out.type === 'string') out.type = (out.type as string).toUpperCase();
  if (out.properties && typeof out.properties === 'object') {
    out.properties = Object.fromEntries(
      Object.entries(out.properties as Record<string, unknown>).map(([k, v]) => [
        k,
        toGeminiSchema(v),
      ])
    );
  }
  if (out.items) out.items = toGeminiSchema(out.items);
  return out;
}

function toGeminiTools(tools: ToolDef[]) {
  return [
    {
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: toGeminiSchema(t.input_schema),
      })),
    },
  ];
}

function turnsToContents(turns: ChatOptions['turns']): GeminiContent[] {
  return turns.map((t) => ({
    role: t.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: collapseContentToText('google', t.content) }],
  }));
}

interface GeminiToolResult {
  text: string;
  functionCalls: { id?: string; name: string; args: Record<string, unknown> }[];
  /** The model's content turn (with functionCall parts), to append in the loop. */
  modelContent: GeminiContent | null;
  rawUsage: RawResult['rawUsage'];
  finishReason: string;
}

/**
 * Fallback id for a Gemini functionCall that arrived without one
 * (`FunctionCall.id` is genuinely optional on the wire — some calls carry
 * it, some don't). Derived from the call's name, its position within *that
 * call's* functionCalls array, and a `scope` — the enclosing loop
 * iteration for `chatWithToolLoop` (which only ever increases across the
 * loop's lifetime), or `0` for `chatWithTools`' single, non-looping call.
 *
 * Stable: recomputed identically from the same response, for both the
 * ToolUse a caller sees and the ToolResult recorded against it. Distinct
 * within one call: two parallel calls to the *same* tool name in one
 * response get different indices — the collision the previous fallback
 * (`f.name` alone) had. Distinct ACROSS a tool loop's iterations too: a
 * fixed index alone is not enough for that, because
 * `ChatWithToolLoopResult.toolUses`/`toolResults` are a flat, whole-loop
 * aggregate (see their doc comments in `src/index.ts` — "across every
 * iteration of the loop"), not a per-iteration structure, so two same-named
 * calls at the same position in two different iterations would otherwise
 * collide in exactly the array a caller correlates by id.
 */
function fallbackToolCallId(name: string, scope: number, indexInCall: number): string {
  return `${name}#${scope}-${indexInCall}`;
}

async function callGenerateWithTools(
  client: GoogleGenAI,
  modelId: string,
  systemPrompt: string,
  contents: GeminiContent[],
  tools: ReturnType<typeof toGeminiTools>
): Promise<GeminiToolResult> {
  return withGenAISpan({ provider: spanProviderOf(client), requestModel: modelId }, async () => {
    const response = await client.models.generateContent({
      model: modelId,
      contents: contents as never,
      config: {
        systemInstruction: systemPrompt,
        // Omit tools when empty (a no-tools finalise call), like the other
        // adapters — an empty tools array would be a malformed request.
        tools: Array.isArray(tools) && tools.length > 0 ? (tools as never) : undefined,
      },
    });
    const u = response.usageMetadata ?? {};
    const candidates = response.candidates ?? [];
    const fcs = (response.functionCalls ?? []) as {
      id?: string;
      name?: string;
      args?: Record<string, unknown>;
    }[];
    const result: GeminiToolResult = {
      text: response.text ?? '',
      functionCalls: fcs
        .filter((f): f is { id?: string; name: string; args?: Record<string, unknown> } => !!f.name)
        .map((f) => ({ id: f.id, name: f.name, args: f.args ?? {} })),
      modelContent: (candidates[0]?.content as GeminiContent | undefined) ?? null,
      rawUsage: {
        inputTokens: u.promptTokenCount ?? 0,
        outputTokens: u.candidatesTokenCount ?? 0,
        cachedInputTokens: u.cachedContentTokenCount ?? 0,
      },
      finishReason: String(candidates[0]?.finishReason ?? ''),
    };
    return {
      result,
      outcome: spanUsageOf(u),
    };
  });
}

/** Single-shot tool-calling: surface the model's functionCalls for the caller
 * to execute. Mirrors the Anthropic adapter's chatWithTools. */
export async function chatWithTools(options: ChatWithToolsOptions): Promise<ChatWithToolsResult> {
  if (options.turns.length === 0)
    throw new Error('google.chatWithTools() requires at least one turn');
  if (options.tools.length === 0)
    throw new Error('google.chatWithTools() requires at least one tool');
  throwIfAborted(options.abortSignal);
  const modelClass: ModelClass = options.modelClass ?? 'reasoning';
  const client = getClient(options.apiKey ?? null);
  const modelId = models[modelClass];

  const r = await callWithRetries(
    () =>
      callGenerateWithTools(
        client,
        modelId,
        options.systemPrompt,
        turnsToContents(options.turns),
        toGeminiTools(options.tools)
      ),
    options.onRetry
  );
  const usage = shapeUsage(r.rawUsage, modelClass);
  await fireUsageHook(options.onUsage, usage, 'google.chatWithTools');
  return {
    // chatWithTools is a single, non-looping call — scope 0.
    toolUses: r.functionCalls.map((f, i) => ({
      id: f.id ?? fallbackToolCallId(f.name, 0, i),
      name: f.name,
      input: f.args,
    })),
    text: r.text,
    stopReason: r.finishReason,
    stopKind: googleStopKind(r.finishReason, r.functionCalls.length > 0),
    usage,
  };
}

/** Multi-turn tool loop: model → execute tools → feed functionResponse parts
 * back, until the model returns a call-free reply (or maxIterations). Mirrors
 * the Anthropic adapter's chatWithToolLoop, in Gemini's content shape. */
export async function chatWithToolLoop(
  options: ChatWithToolLoopOptions
): Promise<ChatWithToolLoopResult> {
  if (options.turns.length === 0)
    throw new Error('google.chatWithToolLoop() requires at least one turn');
  if (options.tools.length === 0)
    throw new Error('google.chatWithToolLoop() requires at least one tool');
  const modelClass: ModelClass = options.modelClass ?? 'reasoning';
  const client = getClient(options.apiKey ?? null);
  const modelId = models[modelClass];
  const tools = toGeminiTools(options.tools);
  const maxIterations = Math.max(1, options.maxIterations ?? 5);

  const contents: GeminiContent[] = turnsToContents(options.turns);
  const allToolUses: ToolUse[] = [];
  const allToolResults: ChatWithToolLoopResult['toolResults'] = [];
  const aggregate: TokenUsage = {
    provider: PROVIDER,
    model: modelId,
    direction: modelClass,
    // Single credential mechanism — see shapeUsage's comment above.
    route: 'api-key',
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  };

  let iteration = 0;
  while (iteration < maxIterations) {
    iteration += 1;
    throwIfAborted(options.abortSignal);
    const r = await callWithRetries(
      () => callGenerateWithTools(client, modelId, options.systemPrompt, contents, tools),
      options.onRetry
    );
    aggregate.inputTokens += r.rawUsage.inputTokens;
    aggregate.outputTokens += r.rawUsage.outputTokens;
    aggregate.cacheReadInputTokens += r.rawUsage.cachedInputTokens;
    await fireUsageHook(
      options.onUsage,
      shapeUsage(r.rawUsage, modelClass),
      'google.chatWithToolLoop'
    );
    if (options.onIteration) {
      try {
        await options.onIteration({
          iteration,
          toolUses: r.functionCalls.map((f, i) => ({
            id: f.id ?? fallbackToolCallId(f.name, iteration, i),
            name: f.name,
            input: f.args,
          })),
          stopReason: r.finishReason,
        });
      } catch (err) {
        console.warn('google.chatWithToolLoop: onIteration callback threw', err);
      }
    }
    if (r.functionCalls.length === 0) {
      return {
        text: r.text,
        toolUses: allToolUses,
        toolResults: allToolResults,
        iterations: iteration,
        usage: aggregate,
      };
    }
    // Append the model's turn (carrying the functionCall parts) verbatim, then a
    // user turn of functionResponse parts.
    if (r.modelContent) contents.push(r.modelContent);
    const responseParts: unknown[] = [];
    for (const [i, fc] of r.functionCalls.entries()) {
      const use: ToolUse = {
        id: fc.id ?? fallbackToolCallId(fc.name, iteration, i),
        name: fc.name,
        input: fc.args,
      };
      allToolUses.push(use);
      let content: string;
      let isError = false;
      try {
        content = collapseContentToText('google', await options.executor(use));
      } catch (err) {
        // An UnsupportedContentBlockError from the executor (an image/document
        // block Gemini cannot carry) becomes a named is_error tool_result,
        // same as every other executor failure and the same rule
        // mcp-bridge.ts already follows -- the model sees the named refusal
        // and the loop continues. An unsupported block in a USER TURN the
        // caller built is a different case (collapseContentToText called
        // outside this try/catch, on turn content) and still throws.
        content = err instanceof Error ? err.message : String(err);
        isError = true;
      }
      responseParts.push({
        functionResponse: { id: fc.id, name: fc.name, response: { output: content } },
      });
      allToolResults.push({ toolUseId: use.id, content, isError });
    }
    contents.push({ role: 'user', parts: responseParts });
  }
  // Iteration cap hit while the model was still calling tools. One FINAL
  // no-tools call forces a written answer synthesised from the history,
  // instead of returning nothing. Degrade to empty text if it fails.
  throwIfAborted(options.abortSignal);
  try {
    const fin = await callWithRetries(
      () =>
        callGenerateWithTools(
          client,
          modelId,
          options.systemPrompt,
          contents,
          [] as ReturnType<typeof toGeminiTools>
        ),
      options.onRetry
    );
    aggregate.inputTokens += fin.rawUsage.inputTokens;
    aggregate.outputTokens += fin.rawUsage.outputTokens;
    aggregate.cacheReadInputTokens += fin.rawUsage.cachedInputTokens;
    await fireUsageHook(
      options.onUsage,
      shapeUsage(fin.rawUsage, modelClass),
      'google.chatWithToolLoop'
    );
    return {
      text: fin.text,
      toolUses: allToolUses,
      toolResults: allToolResults,
      iterations: iteration,
      usage: aggregate,
    };
  } catch (err) {
    console.warn('google.chatWithToolLoop: final synthesis call failed', err);
    return {
      text: '',
      toolUses: allToolUses,
      toolResults: allToolResults,
      iterations: iteration,
      usage: aggregate,
    };
  }
}
