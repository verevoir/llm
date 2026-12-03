/**
 * A fake of `@anthropic-ai/sdk` for tests that mock the module:
 *
 *   vi.mock('@anthropic-ai/sdk', () => import('../test-support/anthropic-sdk.js'));
 *
 * The fake client records its constructor options in `anthropicCtor` and
 * answers `messages.stream` with `anthropicStream` and `messages.create` with
 * `anthropicCreate`, each a `vi.fn` each test scripts. Its `DEFAULT_TIMEOUT`
 * and the error classes it exports are the real SDK's. Vitest gives each test file its own copy of this module,
 * so one file's script never reaches another's. `requestBodies` reads the
 * request bodies a `vi.fn` was called with, and `cacheMarksOf` lists where a
 * body carries `cache_control`; both read any Messages API body, so the
 * `/vertex` tests use them too.
 *
 * The build leaves this directory out (`tsconfig.build.json`), so nothing here
 * is published.
 */

import { vi } from 'vitest';

const realSdk = await vi.importActual<typeof import('@anthropic-ai/sdk')>('@anthropic-ai/sdk');

/** The real SDK's `DEFAULT_TIMEOUT`, read past the module mock. */
export const REAL_SDK_DEFAULT_TIMEOUT: number = realSdk.default.DEFAULT_TIMEOUT;

/** The real SDK's errors for a request that timed out and one the caller's
 * signal aborted. */
export const { APIConnectionTimeoutError, APIUserAbortError } = realSdk;

export const anthropicStream = vi.fn();
export const anthropicCreate = vi.fn();
export const anthropicCtor = vi.fn();

export default class Anthropic {
  static DEFAULT_TIMEOUT = REAL_SDK_DEFAULT_TIMEOUT;
  messages = { stream: anthropicStream, create: anthropicCreate };
  constructor(opts: unknown) {
    anthropicCtor(opts);
  }
}

/** One content block of a message, as the Messages API returns it. */
export interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  [key: string]: unknown;
}

/** A usage object with every count present and 0. */
export const ANTHROPIC_ZERO_USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
};

/** A stream whose final message is `message`, exactly as given, and whose
 * `request_id` (the SDK's getter for the `request-id` header) is `requestId`. */
export function streamOf(message: Record<string, unknown>, requestId?: string) {
  return { on: () => {}, finalMessage: async () => message, request_id: requestId };
}

/** `message` with the non-enumerable `_request_id` the SDK puts on an awaited
 * `messages.create` result (`addResponseIDs` in its `internal/parse.ts`). */
export function withRequestId(
  message: Record<string, unknown>,
  requestId: string
): Record<string, unknown> {
  return Object.defineProperty({ ...message }, '_request_id', {
    value: requestId,
    enumerable: false,
  });
}

/**
 * A `messages.create` that never answers. Like the SDK's, it rejects with
 * `APIUserAbortError` once the `signal` it was given aborts; given none, it
 * never settles.
 */
export function unansweredCreate(
  _body: unknown,
  options?: { signal?: AbortSignal }
): Promise<never> {
  return new Promise((_, reject) => {
    options?.signal?.addEventListener('abort', () => reject(new APIUserAbortError()), {
      once: true,
    });
  });
}

/** A stream whose final message rejects with `error`. */
export function failingStream(error: unknown) {
  return { on: () => {}, finalMessage: () => Promise.reject(error) };
}

/**
 * A message that holds `blocks`, `stopReason` and `usage`, as `messages.create`
 * resolves with it and a stream's `finalMessage` does. `meta` adds top-level
 * fields such as `id` and `model`; without it the message has neither.
 */
export function messageOf(
  blocks: AnthropicBlock[],
  stopReason: string | undefined,
  usage: object = ANTHROPIC_ZERO_USAGE,
  meta: Record<string, unknown> = {}
): Record<string, unknown> {
  return { ...meta, content: blocks, stop_reason: stopReason, usage };
}

/** A Messages API request body, as far as the cache tests read it. */
export interface RequestBody {
  system?: object[];
  messages: { role: string; content: unknown }[];
  [key: string]: unknown;
}

/** The first argument of each call to `fn`, in order: the request bodies a
 * fake `messages.stream` or `messages.create` was given. */
export function requestBodies(fn: { mock: { calls: unknown[][] } }): RequestBody[] {
  return fn.mock.calls.map((call) => call[0] as RequestBody);
}

/**
 * The paths of the blocks in a request `body` that carry `cache_control`, in
 * order: `system.<i>` for a system block and `messages.<i>.<j>` for block `j`
 * of message `i`. A message whose content is a string has no block to carry
 * one. A body without `system` has no system marks. For example
 * `['system.0', 'messages.1.0']`.
 */
export function cacheMarksOf(body: RequestBody): string[] {
  const marked: string[] = [];
  (body.system ?? []).forEach((block, i) => {
    if ('cache_control' in block) marked.push(`system.${i}`);
  });
  body.messages.forEach((message, i) => {
    if (!Array.isArray(message.content)) return;
    (message.content as object[]).forEach((block, j) => {
      if ('cache_control' in block) marked.push(`messages.${i}.${j}`);
    });
  });
  return marked;
}

/** A stream whose final message is {@link messageOf} the same arguments. */
export function messageStream(
  blocks: AnthropicBlock[],
  stopReason: string | undefined,
  usage: object = ANTHROPIC_ZERO_USAGE,
  meta: Record<string, unknown> = {}
) {
  return streamOf(messageOf(blocks, stopReason, usage, meta));
}
