/**
 * @verevoir/llm/claude-cli — held sessions: lifecycle (wave 2a of 5).
 *
 * This is HALF of what was originally proposed as one file in the
 * withdrawn #57 (itself wave 2/4 of the split replacing the withdrawn
 * omnibus #55). #57 was REJECTED by review on
 * `pull-requests-carry-what-why-tests` — 1,799 changed lines, and the
 * file's own header, plus its own test file's `describe` blocks,
 * already showed an unexercised seam: lifecycle (this file) vs. turn
 * execution (`runSessionTurn`, its watchdog, its abort handling, tool
 * arming — landing on top of this as wave 2b). See CHANGELOG's 0.26.8
 * entry for the full account.
 *
 * See index.ts's file header (SESSION-HOLDING TRANSPORT section,
 * landing in wave 3 of this overall split) for the why; this header
 * covers the how. This file has no caller yet (nothing on `main`
 * imports it) — the same leaf-first pattern the embedded MCP bridge
 * landed in at 0.26.6 — its own test file exercises it directly by
 * calling `getOrCreateSession` (exported for exactly this reason; see
 * its own doc comment below).
 *
 * ONE PROCESS PER HANDLE, KEPT ALIVE ACROSS TURNS. `claude -p
 * --input-format stream-json --output-format stream-json` is spawned
 * once per session and left running, rather than the single-shot
 * path's spawn-per-call. A session with NO tools has the single-shot
 * path's flags (`--disallowedTools "*"` / `--strict-mcp-config` /
 * `--no-session-persistence` / `--safe-mode`, and no `--mcp-config`; see
 * index.ts's own file header for why each is there), runs in `tmpdir()`, and
 * is never checked, having no declared tools to compare. A session WITH tools gets a
 * different set, for the reasons in the SECURITY CORRECTION section below,
 * and `--mcp-config` names its own bridge (`mcp-bridge.ts`).
 *
 * THE SYSTEM PROMPT, MODEL, AND TOOL SET ARE FIXED AT SPAWN. `-p`'s
 * `--system-prompt-file` and `--model` are startup flags, not something a
 * stream-json turn can change mid-process, and the MCP bridge's tool
 * declarations are baked into its shim script at generation time. A
 * later call reusing the same handle with a DIFFERENT systemPrompt,
 * model, or tool set is refused with a specific error naming the
 * mismatch (`requireCompatible`, below), rather than either silently
 * keeping the old binding or silently reconfiguring it — the same
 * "declares it rather than pretending" standard this whole adapter
 * holds itself to. Close the session and open a new one to change any
 * of those. The system prompt is handed over in a private temporary file,
 * removed once the session's process has exited, because a command line has a
 * size limit (E2BIG) — see index.ts's SYSTEM PROMPT BY FILE paragraph.
 *
 * DEAD-HANDLE SAFETY. `getOrCreateSession` never distinguishes "this id
 * was never used", "its process already exited", and "it was evicted" —
 * all three simply spawn fresh under the same id. A handle is therefore
 * ALWAYS safe to present: the truth arrives on use, the same shape as a
 * 401, and the caller's own `turns` stay the ground truth regardless of
 * whether the accelerator underneath survived.
 *
 * BOUNDED, SO AN UNRELEASED HANDLE CANNOT ACCUMULATE PROCESSES FOREVER.
 * Two independent bounds, both — a caller that only ever uses
 * `chatWithToolLoop()` without a `session` never hits either, since that
 * path closes its own throwaway session at the end of every call (see
 * index.ts, wave 3):
 *   - {@link SESSION_IDLE_TIMEOUT_MS}: a session with no turn IN FLIGHT
 *     and none started for this long is killed and evicted. (The
 *     "no turn in flight" half of this is a wave-2b concept — see that
 *     wave's own header addition — but the eviction MECHANISM itself
 *     lives entirely here.)
 *   - {@link SESSION_MAX_HELD}: the process-wide cap on LIVE sessions.
 *     Creating one past the cap evicts the least-recently-used first
 *     (touch order is turn order, not creation order).
 *
 * THE TTL IS A RESOURCE POLICY, NOT A CORRECTNESS MECHANISM — and this is
 * only true because of a property that holds everywhere else in this
 * package too: the session is a CACHE over a stateless truth. The
 * caller's own `turns` remain the ground truth (see index.ts's, wave 3,
 * `ClaudeCliChatOptions` doc comment — a held session only ever adds an
 * accelerator on top of that, the same rehydration guarantee every other
 * adapter in this package gives by resending its full `turns` array
 * every call). So the worst case of a session being reclaimed too early
 * is a cold rebuild — a fresh process, cache cold, tools re-declared —
 * never lost work: `getOrCreateSession`'s dead-handle path (below) makes
 * a reclaimed handle behave exactly like one that was never used. That
 * is what makes {@link SESSION_IDLE_TIMEOUT_MS} safe to tune freely in
 * either direction: get it wrong and someone pays in tokens re-warming a
 * cache, never in correctness.
 *
 * ══════════════════════════════════════════════════════════════════
 * SECURITY CORRECTION — WHAT `--tools ""` DOES DEPENDS ON THE COMMAND'S VERSION.
 * ══════════════════════════════════════════════════════════════════
 * On the version index.ts's SECURITY CORRECTION paragraph was confirmed
 * against (the 0.26.3 correction), `--tools` is a space-separated ALLOWLIST
 * and an empty string read as NOT SET, not as an empty list: every session
 * fell through to the CLI's own default built-in tool set. On 2.1.339 the
 * trial of 16 Dec 2026 saw `--tools ""` give an `init` event with no built-in
 * tool, so a session with tools passes it — and trusts the check below, not
 * that reading. Which versions lie between those two is not known.
 *
 * THE FIX HERE IS NOT "ZERO TOOLS", UNLIKE THE SINGLE-SHOT PATH — the
 * operator's own framing: "it is unlikely there will ever be no tools
 * for a conversation". The requirement on THIS path is the caller's own
 * tools and NOTHING ELSE: no built-in tool, no tool of another MCP server,
 * the bridge's tools (via the embedded bridge) reachable.
 *
 * THE FLAGS ARE THE MEANS. The 2.1.339 trial of 16 Dec 2026 read only the
 * `tools` and `mcp_servers` lists of the `init` event under four flag sets,
 * three of which are recorded in the story and named here (the library's flags,
 * those without `--safe-mode`, and the set this file spawns); on that version `--disallowedTools "*"` removes an MCP server's tools and
 * `--safe-mode` switches MCP servers off, so neither is passed with tools.
 * See `buildSessionArgs` for the one-line reason per flag.
 *
 * THE CHECK, NOT THE FLAGS, IS WHAT IS TRUSTED. What a flag of the command
 * does has changed between its versions more than once (`--tools ""` above;
 * `--disallowedTools "*"` and `--safe-mode` on 2.1.339). So `handleStreamLine`
 * compares the names in every `init` event's `tools` the command sends, as a
 * set, with the expected `mcp__llm-tools__<tool>` names, and the first turn
 * must be preceded by one. One more, one fewer, or an `assistant`/`result`
 * event or a tool call before any `init` fails the turn with
 * {@link CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE}, kills the process and drops
 * the session: it fails closed, never retries, never falls back to other
 * flags (which flags to try is a change to this library, made by a person who
 * has read what the command does). A later turn with no fresh `init` is not
 * refused: the tool set is fixed at spawn. Only names are read from the
 * event, and only names reach the error. A `result` with `is_error: true`
 * before any `init` (a start-up or login failure, say) is refused as
 * `failed-before-init` with its own remedy, and an `init` whose `tools` cannot
 * be read as `init-unreadable`; neither repeats the command's text. A process
 * that exits before sending any event keeps its own error, which names the
 * exit code or signal, as that is more useful to the caller than a `reason`.
 *
 * WHAT THE MACHINE'S OWN CONFIGURATION CAN STILL DO, in two parts.
 *  - What the story's "no user setting, hook or plugin" names: user and local
 *    settings, with their hooks, permissions and plugins, are meant to be
 *    excluded by `--setting-sources project`. UNCONFIRMED: the trial did not
 *    read them, and the opt-in live test (session.integration.test.ts) checks
 *    a user hook and a user `deny` permission, not plugins, and has to be run
 *    to confirm. Project settings are looked for in the session's own empty
 *    0700 directory; the live test also plants some in the parent directory,
 *    which cannot show that the command ever looks there. THE ONE EXCEPTION IS MANAGED POLICY
 *    SETTINGS, which can carry hooks: the command is not known to offer a
 *    flag that skips them, and skipping an administrator's enforced policy
 *    would defeat it, so they are left to apply.
 *  - What it does not name: user memory (`~/.claude/CLAUDE.md`), CLAUDE.md
 *    files in parent directories, user skills and custom commands may load.
 *    They add text, not tools, and a tool any of them brought would fail the
 *    check.
 *
 * Wire-shape verification history (three real operator-run probes
 * confirming multi-turn-on-one-process, `--disallowedTools "*"`
 * genuinely removing built-ins, and the terminal envelope's shape) is
 * recorded in full in wave 2b's header addition, next to
 * `runSessionTurn` and `ClaudeCliStreamResultEnvelope` — the pieces that
 * actually consume that confirmation. The `init` event's `tools` and
 * `mcp_servers` rest on the 2.1.339 trial of 16 Dec 2026 and on the
 * opt-in live test, not on those probes.
 *
 * The tool check in THIS file rests on the stream-json shape: a
 * `system`/`init` event whose `tools` is a list of names, `assistant` and
 * `result` events told apart by `type`, and `is_error` on a `result`.
 * If that shape changes the check fails closed: an unreadable `tools` is
 * refused as `init-unreadable`; an `init` never recognised leaves the
 * first `assistant` or `result` to be refused as `no-init`; and if those
 * events are not recognised either, the turn's watchdog ends it. No turn
 * runs before a matching `init` has been seen.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { StopKind, ToolDef } from '../index.js';
import { anthropicStopKind } from '../anthropic/stop-kind.js';
import { allowedEnv } from './env.js';
import {
  BRIDGE_SERVER_NAME,
  createToolBridge,
  type ArmedTurnState,
  type ToolBridge,
} from './mcp-bridge.js';
import { resolveCliVersion } from './version.js';
import type { BridgeToolResult } from './mcp-bridge.js';
import type { ToolExecutor, ToolUse } from '../index.js';
import {
  removeSystemPromptFile,
  writeSystemPromptFile,
  type SystemPromptFile,
} from './system-prompt-file.js';

/** An opaque handle to a held `claude` session — see index.ts's file
 * header (wave 3) for the full contract. Carries nothing but an id:
 * every fact about the session it names lives in this module's own
 * internal map, never on the handle itself, so a handle is safe to
 * serialise, log, or hold past the session's own life without leaking
 * anything. */
export interface ClaudeCliSessionHandle {
  readonly id: string;
}

/** How long a session with NO TURN IN FLIGHT is kept alive before being
 * killed and evicted — the gap between turns, never a turn's own
 * length. Cancelled while a turn is pending; rescheduled once it
 * settles (both of those are wave 2b's `runSessionTurn`, since "a turn
 * is in flight" is a concept only it can observe). A resource policy,
 * freely tunable — getting it wrong costs a token-spending cold
 * rebuild, never correctness, because the caller's own turns remain the
 * ground truth. */
export const SESSION_IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

/** The process-wide cap on LIVE held sessions. Creating one past the cap
 * evicts the least-recently-used first. */
export const SESSION_MAX_HELD = 4;

/** One turn's pending state, shared with wave 2b's `runSessionTurn`
 * (which is the only thing that ever CREATES one — see that wave's
 * header) but read here too: `killHeld` must reject an in-flight turn
 * rather than leaving its promise to hang forever if the session dies
 * or is evicted mid-turn, and `handleStreamLine` (below) is what
 * resolves one when a terminal `result` event arrives. */
interface PendingTurn {
  resolve: (envelope: { raw: ClaudeCliStreamResultEnvelope; assistantEventCount: number }) => void;
  reject: (err: unknown) => void;
  assistantEventCount: number;
  watchdog: ReturnType<typeof setTimeout>;
  /** Clears the watchdog and removes the abort listener
   * `runSessionTurn`'s promise executor registered. Must be called from
   * EVERY path that can settle a pending turn — including `killHeld`
   * (below), which is reached from OUTSIDE `runSessionTurn` via
   * `closeSession`, `evictOverCapacity`, and dead-session cleanup, and
   * so is itself a settlement path, not just an internal one. Idempotent
   * — safe to call more than once — so every path can call it
   * unconditionally regardless of who settles the turn first. See
   * CHANGELOG.md's 0.27.1 entry for the bug this fixes and its history. */
  teardown: () => void;
}

interface HeldSession {
  id: string;
  child: ChildProcessWithoutNullStreams;
  bridge: ToolBridge | null;
  toolNames: string[];
  /** The `mcp__<server>__<tool>` names the command must list in `init`;
   * empty for a session with no tools, which is never checked. */
  expectedTools: string[];
  /** The one place that says whether a tool call may run: open only while the
   * last check passed and the session has not been refused. `handleStreamLine`
   * sets it when an `init` lists exactly `expectedTools`; `failToolCheck`
   * clears it, first, for every reason, so a later mismatching `init` closes it
   * too. It does not open again after a refusal: `closed` is set at the same
   * time and `handleStreamLine` skips the check once it is set.
   * `failToolCheck` is the only writer of `refusal`. The readers are the gate
   * (`gateOnInitCheck`) and `handleStreamLine`'s early `assistant`/`result`
   * check (`no-init`, `failed-before-init`). After a refusal the gate finds it
   * clear and refuses, the early check is skipped because `closed` is set, and
   * no `init` can set it again.
   * Every close, refused or not, disarms the bridge at once, so no new call
   * reaches the gate afterwards; only an executor already started completes
   * (`mcp-bridge.test.ts`: a call in flight across `close()`).
   * Always `false` for a session with no tools, which has nothing to check. */
  initChecked: boolean;
  /** Set once the session has been refused; a turn that finds it rejects with it. */
  refusal: Promise<ClaudeCliSessionToolsMismatchError> | null;
  /** Set when a turn took `refusal`, so the refusal is not also logged. */
  refusalTaken: boolean;
  systemPrompt: string;
  /** The file `systemPrompt` was handed to the process in. */
  promptFile: SystemPromptFile;
  model: string | undefined;
  idleTimer: ReturnType<typeof setTimeout>;
  closed: boolean;
  lineBuffer: string;
  pending: PendingTurn | null;
}

/** The stream-json turn's terminal `{"type":"result",...}` line — see
 * wave 2b's header addition for the real-invocation confirmation this
 * shape rests on. Declared here (not in wave 2b) because `PendingTurn`,
 * above, needs it for `resolve`'s parameter type, and `handleStreamLine`
 * (below) is what actually parses a raw line into one. */
interface ClaudeCliStreamResultEnvelope {
  type?: string;
  result?: string;
  is_error?: boolean;
  subtype?: string;
  stop_reason?: string;
  /** The CLI's own session id for this turn — same field, same shape, as
   * index.ts's `ClaudeCliResultEvent.session_id`. Reused across EVERY
   * turn on a held session — never unique per call, so never used as a
   * provider request id (see `uuid`, below). */
  session_id?: string;
  /** A real, per-turn-unique id on the terminal result event — confirmed
   * on a real invocation (this file's own `REAL_AUTH_FAILURE_ENVELOPE`
   * fixture in session.test.ts carries it, until now an unmodeled
   * field). Unlike `session_id`, this changes every turn, which is why
   * `SessionTurnResult.uuid` / `providerRequestId` is built from this,
   * not `session_id` (#73 review fix). */
  uuid?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    /** The extended-cache-TTL breakdown — same field, same shape, as
     * index.ts's `ClaudeCliResultEvent.usage.cache_creation`. */
    cache_creation?: {
      ephemeral_5m_input_tokens?: number;
      ephemeral_1h_input_tokens?: number;
    };
  };
  modelUsage?: Record<
    string,
    {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadInputTokens?: number;
      cacheCreationInputTokens?: number;
      costUSD?: number;
      canonicalModel?: string;
    }
  >;
  /** See wave 2b's `PermissionDenial` doc comment — present on every
   * real envelope this repo has captured so far, always empty; its
   * shape when POPULATED is unconfirmed. Declared here only as a field
   * on the envelope; extraction into a typed `PermissionDenial[]` is
   * wave 2b's own concern, since only `runSessionTurn` reads it. */
  permission_denials?: unknown[];
  /** Same field, same shape, as index.ts's `ClaudeCliResultEvent.total_cost_usd`. */
  total_cost_usd?: unknown;
}

const HELD = new Map<string, HeldSession>();

/** Sessions currently being spawned — one promise per handle id, held
 * synchronously from the moment a fresh (or dead/evicted) handle is
 * first claimed until spawn + bridge setup finishes, one way or the
 * other.
 *
 * FIXES A REAL DEFECT A REVIEW CAUGHT, not a hypothetical one. Without
 * this, the async work spawning a session does — killing a dead
 * predecessor, `createToolBridge`'s own mkdtemp/writeFile/TCP-listen —
 * ran between "is anything held under this id" and `HELD.set` landing.
 * Two `getOrCreateSession` calls issued back-to-back on the SAME fresh
 * (or dead/evicted) handle both read `HELD` as empty, both spawned a
 * full `claude` process + tool bridge, and the second `HELD.set`
 * silently overwrote the first — orphaning its process, its bridge's
 * listening socket, and its temp directory, none of which any cleanup
 * path (`closeSession`, idle eviction, LRU eviction) could ever reach
 * again.
 *
 * Reserving the slot HERE, synchronously — before ANY `await` in
 * `getOrCreateSession`, including the dead-session cleanup path, not
 * just bridge creation — closes the window: a second call on the same
 * handle sees the reservation and awaits the SAME spawn rather than
 * starting its own. See `requireCompatible` for what it gets back. */
const INITIALIZING = new Map<string, Promise<HeldSession>>();

/** A fresh, opaque session handle. Spawns nothing yet — the first
 * `getOrCreateSession` call against it (via wave 2b's
 * `runSessionTurn`) is what actually starts `claude`, so creating a
 * handle you never use costs nothing. */
export function createSession(): ClaudeCliSessionHandle {
  return { id: randomUUID() };
}

/** Release a held session explicitly: kill its process (if live), tear
 * down its bridge, and stop its idle timer. Idempotent — closing an
 * unknown or already-closed handle is a no-op, the same dead-handle
 * safety `getOrCreateSession` gives a fresh call. */
export async function closeSession(handle: ClaudeCliSessionHandle): Promise<void> {
  const session = HELD.get(handle.id);
  if (!session) return;
  HELD.delete(handle.id);
  await killHeld(session);
}

/** Test-only: kill and clear every held session so a test file starts
 * clean rather than inheriting a process left running by an earlier
 * test — mirrors version.ts's `resetClaudeCliVersionCacheForTests`. Never
 * called from production code. */
export function resetClaudeCliSessionsForTests(): void {
  const sessions = [...HELD.values()];
  HELD.clear();
  for (const session of sessions) void killHeld(session);
}

// Never rejects (`kill` is guarded, `bridge.close` swallows its failures), so
// every `void killHeld(...)` is safe; `closed` is set before the first await.
async function killHeld(session: HeldSession): Promise<void> {
  if (session.closed) return;
  session.closed = true;
  clearTimeout(session.idleTimer);
  if (session.pending) {
    const pending = session.pending;
    session.pending = null;
    // killHeld is itself a settlement path, reached from OUTSIDE
    // runSessionTurn via closeSession, evictOverCapacity, and
    // dead-session cleanup — so it must call teardown() too, the same as
    // every path inside runSessionTurn does.
    pending.teardown();
    pending.reject(
      new Error(`claude-cli: session ${session.id} was closed/evicted while a turn was in flight`)
    );
  }
  try {
    session.child.kill();
  } catch {
    // Already dead — nothing to do.
  }
  if (session.bridge) await session.bridge.close();
}

function touchLRU(id: string): void {
  const s = HELD.get(id);
  if (!s) return;
  HELD.delete(id);
  HELD.set(id, s); // Map preserves insertion order — re-insert = "most recent".
}

function evictOverCapacity(): void {
  while (HELD.size > SESSION_MAX_HELD) {
    const oldestId = HELD.keys().next().value;
    if (oldestId === undefined) break;
    const oldest = HELD.get(oldestId);
    if (!oldest) break;
    HELD.delete(oldestId);
    void killHeld(oldest);
  }
}

/** Exported so wave 2b's `runSessionTurn` can call it once a turn
 * settles — idle eviction is scheduled here (at spawn) and rescheduled
 * there (after each turn), but the scheduling mechanism itself belongs
 * with the rest of this file's bounds machinery. */
export function scheduleIdleEviction(session: HeldSession): void {
  clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    HELD.delete(session.id);
    void killHeld(session);
  }, SESSION_IDLE_TIMEOUT_MS);
  if (typeof session.idleTimer.unref === 'function') session.idleTimer.unref();
}

function sameNames(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((v, i) => v === sortedB[i]);
}

function describeCloseLike(code: number | null, signal: NodeJS.Signals | null): string {
  return signal !== null ? `killed by signal ${signal}` : `exited with code ${String(code)}`;
}

/** The `.code` on the error a turn rejects with when the command's `init`
 * event did not list exactly a session's declared tools — see
 * {@link ClaudeCliSessionToolsMismatchError}. Not retryable
 * (`classifyLlmError` gives `'other'`). */
export const CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE = 'CLAUDE_CLI_SESSION_TOOLS_MISMATCH' as const;

/** What a turn rejects with when a session with tools was not seen to have
 * exactly its declared tools. `missingTools` are in the declared form,
 * `mcp__llm-tools__<tool>`; `unexpectedTools` are whatever the command listed
 * (`Bash`, `mcp__other__x`, …), raw, and escaped only in the message.
 * `cliVersion` is `undefined` when `claude --version` could not be read (the
 * message then says "unknown"; the field never holds a made-up value).
 * `reason` says which case, each with its own remedy in the message:
 * `'tools-mismatch'` (an `init` listed other tools), `'init-unreadable'` (an
 * `init` came but its `tools` could not be read), `'failed-before-init'` (a
 * `result` with `is_error: true` came before any `init`: likely a start-up or
 * login failure) and `'no-init'` (any other `assistant` or `result` event, or
 * a tool call, came before any `init`). A process that exits before sending any event keeps its
 * own error, which names the exit code or signal. The check compares names as
 * a set, so a declared name listed twice is accepted: it gives the model no
 * further tool. The message holds no text of the command beyond its version
 * and tool names. */
export type ClaudeCliSessionToolsMismatchError = Error & {
  code: typeof CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE;
  cliVersion: string | undefined;
  unexpectedTools: string[];
  missingTools: string[];
  reason: ToolsMismatchReason;
};

type ToolsMismatchReason = 'tools-mismatch' | 'init-unreadable' | 'failed-before-init' | 'no-init';

const VERSION_REMEDY =
  "this claude version may treat this library's flags differently — use a claude version the " +
  'check passes on, or report the version and lists';

const LOGIN_REMEDY =
  'this is likely a start-up or login failure: check that claude runs and is logged in from the ' +
  'same environment as this process (its own message is not repeated here)';

function toolsMismatchError(
  sessionId: string,
  cliVersion: string | undefined,
  unexpectedTools: string[],
  missingTools: string[],
  reason: ToolsMismatchReason
): ClaudeCliSessionToolsMismatchError {
  const unexpected = [...unexpectedTools].sort();
  const missing = [...missingTools].sort();
  // JSON.stringify escapes control characters and newlines in text the command chose.
  const version = cliVersion === undefined ? 'unknown' : JSON.stringify(cliVersion);
  const render = (names: string[]) => names.map((n) => JSON.stringify(n)).join(', ');
  const checked = `so its tools could not be checked (missing: [${render(missing)}])`;
  const messages: Record<ToolsMismatchReason, { what: string; remedy: string }> = {
    'tools-mismatch': {
      what: `listed tools other than the declared ones (unexpected: [${render(unexpected)}]; missing: [${render(missing)}])`,
      remedy: VERSION_REMEDY,
    },
    'init-unreadable': {
      what: `sent an init event whose tools list could not be read, ${checked}`,
      remedy: VERSION_REMEDY,
    },
    'failed-before-init': {
      what: `reported a failure before any init event, ${checked}`,
      remedy: LOGIN_REMEDY,
    },
    'no-init': {
      what: `sent no init event listing its tools before the model's output, ${checked}`,
      remedy: VERSION_REMEDY,
    },
  };
  const { what, remedy } = messages[reason];
  return Object.assign(
    new Error(
      `claude-cli: held session ${sessionId} refused — claude ${version} ${what}; ${remedy}`
    ),
    {
      code: CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE,
      cliVersion,
      unexpectedTools: unexpected,
      missingTools: missing,
      reason,
    }
  );
}

/** Flags for a held session's spawn — the streaming counterpart of
 * index.ts's own `buildArgs` for the single-shot path. The system prompt is
 * passed as a path (index.ts's SYSTEM PROMPT BY FILE paragraph). See this file's
 * header for why each stream-json flag is here.
 *
 * `bridge` is `null` for a session with no tools, whose flags are the
 * single-shot path's (see index.ts's header): `--disallowedTools "*"`, which the
 * third probe in `runSessionTurn`'s WIRE-SHAPE VERIFICATION HISTORY saw
 * report `"tools":[]` on all three `init` events, on a version not recorded.
 * The set with tools differs; see this file's SECURITY CORRECTION section.
 * With one, it carries the bridge's
 * config path and the declared tool names, and the flags are the set below. What a flag of the command does has
 * changed between its versions, so these are the MEANS and `handleStreamLine`'s
 * check of the `init` event is what is trusted. The 2.1.339 trial of 16 Dec
 * 2026 read only the `tools` and `mcp_servers` of the `init` event:
 *  - `--tools ""`: no built-in tool on 2.1.339 (the 0.26.3 correction saw it read
 *    as "not set" on another version).
 *  - `--allowedTools <each name>`: the bridge's tools need no permission prompt.
 *    The names are separate arguments ending at `--setting-sources`; that the
 *    command admits two names given this way rests on a second trial, outside
 *    this repository, on 16 Dec 2026: one turn through the library as built at
 *    this base, on claude 2.1.339, with a session declaring two tools; the init
 *    event listed exactly the two, and the model called each. And on the opt-in
 *    live test's two-tool case (session.integration.test.ts, case 1b).
 *  - `--setting-sources project`: meant to leave out user and local settings,
 *    so no user hooks, permissions or enabled plugins. UNCONFIRMED beyond what
 *    the opt-in live test (session.integration.test.ts) reads. `project`
 *    rather than an empty list, which is unproven on 2.1.339; the spawn's cwd
 *    is the prompt file's own directory, which holds nothing for `project` to
 *    load.
 *  - `--strict-mcp-config` + `--mcp-config`: the bridge is the only MCP server.
 *  - `--no-session-persistence`: asks the command to keep no session history;
 *    its effect is not observed here.
 *  - no `--safe-mode`: on 2.1.339 it switches the bridge off. */
function buildSessionArgs(
  systemPromptPath: string,
  model: string | undefined,
  bridge: { mcpConfigPath: string; expectedTools: readonly string[] } | null
): string[] {
  const args = [
    '-p',
    '--system-prompt-file',
    systemPromptPath,
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    // CONFIRMED necessary by a real invocation, not relayed from docs:
    // `-p --output-format stream-json` without this fails immediately
    // with "Error: When using --print, --output-format=stream-json
    // requires --verbose" (exit 1) before producing any stream-json line
    // at all — see wave 2b's header for the invocation history.
    '--verbose',
  ];
  if (bridge) {
    args.push(
      '--tools',
      '',
      '--allowedTools',
      ...bridge.expectedTools,
      '--setting-sources',
      'project',
      '--strict-mcp-config',
      '--mcp-config',
      bridge.mcpConfigPath,
      '--no-session-persistence'
    );
  } else {
    // The tool-free session's set only; why, in this function's doc comment.
    args.push('--disallowedTools', '*', '--strict-mcp-config');
    args.push('--no-session-persistence', '--safe-mode');
  }
  if (model) args.push('--model', model);
  return args;
}

/** The tool names in a `system`/`init` event's `tools`, or `null` when `tools`
 * is not an array of strings. The only thing read of the event: the boundary
 * where the command's output is validated, so nothing else of it reaches the
 * check or an error. */
function readInitToolNames(evt: unknown): string[] | null {
  const tools = (evt as { tools?: unknown }).tools;
  if (!Array.isArray(tools) || !tools.every((t): t is string => typeof t === 'string')) return null;
  return tools;
}

/** Refuse a session with tools whose tools were not seen to be exactly the
 * declared ones: fail closed. The pending turn is detached first so
 * `killHeld`'s generic "closed/evicted" rejection cannot win, then the process
 * is ended and the session dropped. The error needs the command's version,
 * read only now — a matching session never pays for it — so the turn is
 * rejected once that is known; with no turn pending only the code, the
 * session id and the reason are logged, so a session that vanished leaves its
 * cause without the command's output (version, tool names) in a log.
 *
 * Why not retry, or fall back to other flags: which flags to try is a change to
 * this library, made by a person who has read what the command does. */
function failToolCheck(
  session: HeldSession,
  listed: string[] | null,
  reason: ToolsMismatchReason
): void {
  session.initChecked = false;
  const pending = session.pending;
  session.pending = null;
  pending?.teardown();
  if (HELD.get(session.id) === session) HELD.delete(session.id);
  void killHeld(session);

  const expected = new Set(session.expectedTools);
  const seen = new Set(listed ?? []);
  const unexpected = [...seen].filter((name) => !expected.has(name));
  const missing = session.expectedTools.filter((name) => !seen.has(name));
  // Kept on the session for the call that is still inside `getOrCreateSession`
  // when the `init` arrives and has no `pending` yet; a later call on the
  // handle finds no session in `HELD` and starts, and checks, a new process.
  const refusal = versionWithinBound().then((version) =>
    toolsMismatchError(session.id, version, unexpected, missing, reason)
  );
  session.refusal = refusal;
  void refusal.then((err) => {
    if (pending) pending.reject(err);
    else if (!session.refusalTaken) {
      console.warn(`${err.code}: held session ${session.id} refused (${reason})`);
    }
  });
}

/** What the model is told when a tool call is refused: fixed, so nothing of the
 * session reaches it. */
const TOOL_CALL_BEFORE_INIT_REFUSAL =
  "claude-cli: tool call refused: this session's tools have not been checked";

/** Wrap the caller's executor so it runs only while the session's last `init`
 * check passed and the session has not been refused. A call before the first
 * check is refused, not held: the command sends
 * `init` before anything else, so a call ahead of it is a session that is not
 * what it should be. The turn fails as `no-init` (the same remedy as an early
 * `assistant`/`result` event, so the error does not say which tripped it), the
 * process is ended, and the throw makes the bridge answer `isError`.
 *
 * Threats considered: a call racing ahead of `init`; repeated early calls,
 * which refuse the session once (`failToolCheck` sets `refusal` and disarms the
 * bridge synchronously, so a later call is answered by the disarmed bridge);
 * a later `init` that does not match, and a refusal for any other reason
 * (`init-unreadable`, `no-init`, `failed-before-init`): each clears
 * `initChecked` in `failToolCheck`, so the call is refused like a call before
 * `init`, and `failToolCheck` is not called again because `refusal` is set.
 * When the gate opens and shuts is described on `HeldSession.initChecked`.
 * There are two layers: `killHeld` disarms the bridge synchronously, and the
 * gate refuses on its own, so a call that reaches it before the close has taken
 * effect still does not run. What the model learns is only
 * {@link TOOL_CALL_BEFORE_INIT_REFUSAL}. */
function gateOnInitCheck(session: HeldSession, executor: ToolExecutor): ToolExecutor {
  return (toolUse) => {
    if (session.initChecked) return executor(toolUse);
    if (!session.refusal) failToolCheck(session, null, 'no-init');
    throw new Error(TOOL_CALL_BEFORE_INIT_REFUSAL);
  };
}

/** How long a refused session waits for the command's version before its
 * error is built with the version unknown.
 *
 * Source: the 10 s bound `chat.integration.test.ts`'s preflight puts on
 * `claude --version`, chosen there for a test, NOT re-measured for this use.
 * `--version` makes no model call, so it is ample. The shared version probe
 * (version.ts) has only `runClaudeCli`'s 10-minute idle timeout, and a
 * refusal must not wait on that. Too high: a refusal is delayed by up to this
 * long when the command hangs. Too low: the error reports `unknown` and loses
 * its main diagnostic. The shared probe is left running, never killed here,
 * since `chat()` reads the same cached result.
 *
 * A refusal settles within this bound. An abort of the turn during the wait
 * is not honoured: the process is already ended and the turn's abort
 * listener is already removed.
 * To re-derive: time `claude --version` on the installed command (2.1.339 at
 * the time of writing) and allow generous headroom over it. */
export const TOOL_CHECK_VERSION_WAIT_MS = 10_000;

function versionWithinBound(): Promise<string | undefined> {
  return new Promise((resolve) => {
    // Not unref'd: a caller is waiting on this refusal, so it must settle at the bound.
    const timer = setTimeout(() => resolve(undefined), TOOL_CHECK_VERSION_WAIT_MS);
    void resolveCliVersion().then((version) => {
      clearTimeout(timer);
      resolve(version);
    });
  });
}

/** Parse and dispatch one stdout line from a held session's process.
 * For a session with tools, the `system`/`init` event's tool names are
 * checked first (see this file's SECURITY CORRECTION section): every `init`
 * the command sends is checked, and an `assistant` or `result` event before
 * any matching `init` is refused too (as is a tool call, by
 * `gateOnInitCheck`). A later turn with no fresh `init` is
 * not: the tool set is fixed at spawn. Other event types
 * (echoed `user` turns, partial `stream_event`s, …) are observed and
 * discarded — only `assistant` (counted, as this transport's proxy for "an
 * iteration happened") and `result` (resolves the pending turn) matter to
 * this adapter's contract. A line that isn't valid JSON is warned about, not
 * treated as fatal on its own — wave 2b's per-turn watchdog is what catches a
 * genuine hang. */
function handleStreamLine(session: HeldSession, line: string): void {
  let evt: ClaudeCliStreamResultEnvelope;
  try {
    evt = JSON.parse(line);
  } catch {
    console.warn(
      `claude-cli: held session ${session.id} emitted a stream-json line that was not valid ` +
        `JSON — ignoring it: ${line.slice(0, 200)}`
    );
    return;
  }
  if (session.expectedTools.length > 0 && !session.closed) {
    if (evt.type === 'system' && evt.subtype === 'init') {
      const listed = readInitToolNames(evt);
      const expected = new Set(session.expectedTools);
      const exact =
        listed !== null &&
        new Set(listed).size === expected.size &&
        listed.every((name) => expected.has(name));
      if (exact) {
        session.initChecked = true;
        return;
      }
      failToolCheck(session, listed, listed === null ? 'init-unreadable' : 'tools-mismatch');
      return;
    }
    if ((evt.type === 'assistant' || evt.type === 'result') && !session.initChecked) {
      // Only the `is_error` flag is read, never the command's own text.
      failToolCheck(
        session,
        null,
        evt.type === 'result' && evt.is_error === true ? 'failed-before-init' : 'no-init'
      );
      return;
    }
  }
  if (!session.pending) return; // An event with no turn waiting on it — nothing to feed.
  if (evt.type === 'assistant') {
    session.pending.assistantEventCount += 1;
    return;
  }
  if (evt.type === 'result') {
    const pending = session.pending;
    session.pending = null;
    // teardown() clears the watchdog AND removes the abort listener —
    // see PendingTurn's own doc comment for the bug this fixes (wave 4).
    pending.teardown();
    pending.resolve({ raw: evt, assistantEventCount: pending.assistantEventCount });
  }
}

function wireSessionEvents(session: HeldSession): void {
  session.child.stdout.on('data', (chunk: Buffer) => {
    session.lineBuffer += chunk.toString();
    let idx: number;
    while ((idx = session.lineBuffer.indexOf('\n')) >= 0) {
      const line = session.lineBuffer.slice(0, idx);
      session.lineBuffer = session.lineBuffer.slice(idx + 1);
      if (line.trim()) handleStreamLine(session, line);
    }
  });

  const onGone = (reason: string) => {
    session.closed = true;
    HELD.delete(session.id);
    clearTimeout(session.idleTimer);
    if (session.pending) {
      const pending = session.pending;
      session.pending = null;
      pending.teardown();
      pending.reject(
        new Error(
          `claude-cli: session ${session.id}'s process ${reason} mid-turn — the turn's result ` +
            'was never received.'
        )
      );
    }
    if (session.bridge) void session.bridge.close();
  };
  const removePromptFile = () =>
    void removeSystemPromptFile(session.promptFile, `claude-cli: session ${session.id}`);
  session.child.on('close', (code, signal) => {
    removePromptFile();
    onGone(describeCloseLike(code, signal));
  });
  session.child.on('error', (err) => {
    // A started process also emits 'error' while still running; only one with no pid never started.
    if (session.child.pid === undefined) removePromptFile();
    onGone(`could not run — ${err instanceof Error ? err.message : String(err)}`);
  });
}

interface SessionBinding {
  tools: ToolDef[];
  systemPrompt: string;
  model: string | undefined;
}

/** Shared compatibility check used by every path that hands back an
 * existing OR just-finished-initializing session — see the file
 * header's THE SYSTEM PROMPT, MODEL, AND TOOL SET ARE FIXED AT SPAWN
 * paragraph. Extracted so a call that arrives while another is still
 * spawning (see `INITIALIZING` above) enforces the identical rule a
 * synchronous existing-session hit does, rather than silently handing
 * back a session bound to whichever caller's binding won the race. */
function requireCompatible(session: HeldSession, id: string, binding: SessionBinding): HeldSession {
  const compatible =
    sameNames(
      session.toolNames,
      binding.tools.map((t) => t.name)
    ) &&
    session.systemPrompt === binding.systemPrompt &&
    session.model === binding.model;
  if (!compatible) {
    throw new Error(
      `claude-cli: session ${id} is already bound to a different systemPrompt/model/tool ` +
        "set — a held session's claude process is fixed at spawn. Close it (closeSession) and " +
        'open a new one to change any of those, rather than silently keeping the old binding or ' +
        'reconfiguring it mid-session.'
    );
  }
  return session;
}

/** Get the live session behind `handle`, spawning one if none exists,
 * the existing one has died/been evicted, or the caller asked for an
 * incompatible binding — see this file's header for the dead-handle and
 * fixed-binding contracts this implements, and `INITIALIZING`'s own doc
 * comment for the concurrent-first-use race this function closes.
 *
 * EXPORTED — not merely internal — specifically so this PR's own test
 * file can exercise spawn/reuse/dead-handle/eviction directly, since
 * this file has no other caller yet (wave 2b's `runSessionTurn`, the
 * eventual production caller, is the next PR in this split). The same
 * "confirmed leaf, tested standalone" pattern the embedded MCP bridge
 * (0.26.6) shipped in. */
export async function getOrCreateSession(
  handle: ClaudeCliSessionHandle,
  binding: SessionBinding
): Promise<HeldSession> {
  // A concurrent call already claimed this handle and is still
  // spawning — wait for THAT spawn rather than racing a second one.
  // Checked first: this map is exactly where the reservation lives for
  // the whole window between claiming the slot and HELD.set landing.
  const inFlight = INITIALIZING.get(handle.id);
  if (inFlight) {
    return requireCompatible(await inFlight, handle.id, binding);
  }

  const existing = HELD.get(handle.id);
  if (existing && !existing.closed) {
    const session = requireCompatible(existing, handle.id, binding);
    // Idle-timer management lives entirely in wave 2b's runSessionTurn
    // (clear on turn start, reschedule once it settles) — rescheduling
    // here too would restart the countdown before the turn even begins,
    // which is harmless but redundant, so it's left to the one place
    // that actually knows the turn's start/end.
    touchLRU(handle.id);
    return session;
  }

  // Either nothing is held under this id, or what's held is dead/closed
  // (existing.closed === true — the only way execution reaches here
  // past the branch above) and needs cleaning up before a fresh spawn.
  // Reserve the slot SYNCHRONOUSLY, before ANY await below — including
  // the dead-session cleanup, not just createToolBridge — so a
  // concurrent call arriving anywhere in this window sees the
  // reservation instead of racing a second spawn past it.
  const initPromise = (async (): Promise<HeldSession> => {
    if (existing) {
      // A dead/closed entry left in the map (the process exited between
      // turns, or was evicted) — clean it up before spawning fresh under
      // the same id. THIS is the "presenting a dead handle starts fresh"
      // contract: nothing here distinguishes "never seen this id" from
      // "it died" from "it was evicted".
      HELD.delete(handle.id);
      await killHeld(existing);
    }

    const scope = `claude-cli: session ${handle.id}`;
    let promptFile: SystemPromptFile;
    try {
      promptFile = await writeSystemPromptFile(binding.systemPrompt);
    } catch (err) {
      throw new Error(
        `${scope}: could not run the claude CLI — could not write the system prompt file under ` +
          `${tmpdir()}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }

    let bridge: ToolBridge | null;
    let child: ChildProcessWithoutNullStreams;
    let expectedTools: string[] = [];
    try {
      bridge = binding.tools.length > 0 ? await createToolBridge(binding.tools) : null;
      expectedTools = (bridge?.toolNames ?? []).map(
        (name) => `mcp__${BRIDGE_SERVER_NAME}__${name}`
      );
      const args = buildSessionArgs(
        promptFile.path,
        binding.model,
        bridge ? { mcpConfigPath: bridge.mcpConfigPath, expectedTools } : null
      );
      // With tools, the prompt file's own 0700 directory: it holds nothing
      // else, so `--setting-sources project` has nothing to load there and no
      // other user can plant anything in it.
      child = spawn('claude', args, {
        env: allowedEnv(process.env),
        cwd: bridge ? dirname(promptFile.path) : tmpdir(),
      }) as ChildProcessWithoutNullStreams;
    } catch (err) {
      // No child exists to end, so nothing else would remove the file.
      await removeSystemPromptFile(promptFile, scope);
      throw err;
    }

    const session: HeldSession = {
      id: handle.id,
      child,
      bridge,
      toolNames: binding.tools.map((t) => t.name),
      expectedTools,
      initChecked: false,
      refusal: null,
      refusalTaken: false,
      systemPrompt: binding.systemPrompt,
      promptFile,
      model: binding.model,
      idleTimer: setTimeout(() => {}, 0),
      closed: false,
      lineBuffer: '',
      pending: null,
    };
    clearTimeout(session.idleTimer);
    wireSessionEvents(session);
    HELD.set(handle.id, session);
    scheduleIdleEviction(session);
    evictOverCapacity();
    return session;
  })();
  INITIALIZING.set(handle.id, initPromise);
  try {
    return await initPromise;
  } finally {
    INITIALIZING.delete(handle.id);
  }
}

/** How long a single turn waits for a terminal `result` event before
 * the held process is killed and the turn refuses. A wire shape this
 * repository has not independently confirmed must fail loudly, not
 * hang — see this section's CONFIRMED bullets below for what real
 * operator-run invocations have actually shown.
 *
 * ══════════════════════════════════════════════════════════════════
 * WIRE-SHAPE VERIFICATION HISTORY — three real operator-run probes.
 * ══════════════════════════════════════════════════════════════════
 *
 * A SECOND PROBE (the first to run to completion, though it failed on
 * expired OAuth rather than reaching a tool call) CONFIRMED two of this
 * file's most load-bearing assumptions, by direct observation rather
 * than documentation:
 *
 *   CONFIRMED: one process serves MULTIPLE turns. Two
 *   `{"type":"result",...}` lines appeared on the same stdout stream,
 *   sharing one `session_id`, distinguished only by `result_index: 0`
 *   then `result_index: 1` — a single `claude` invocation, one exit
 *   code for the whole run, no process exit between the two turns.
 *
 *   CONFIRMED: the terminal `result` line's shape matches
 *   {@link ClaudeCliStreamResultEnvelope} field-for-field — `type`,
 *   `result`, `is_error`, `subtype`, `stop_reason`, `usage`,
 *   `modelUsage` were all present, alongside several unmodeled fields
 *   that this file correctly ignores rather than choking on.
 *
 *   A SHARP EDGE THIS RUN SURFACED, ALREADY HANDLED CORRECTLY: the
 *   observed envelope had `"subtype":"success"` sitting ALONGSIDE
 *   `"is_error":true`. `subtype` describes how the request/response
 *   CYCLE ended, not whether the CONTENT is an error — this file's own
 *   error check (below, in `runSessionTurn`) already reads `is_error`,
 *   never `subtype`.
 *
 *   STILL GENUINELY OPEN from this run: the failure was authentication,
 *   arriving IN-BAND on stdout's own `result` field, with stderr EMPTY —
 *   a live illustration of why this file never trusts stderr or exit
 *   code alone. No model call ever reached the point of deciding
 *   whether to invoke a tool.
 *
 * A THIRD PROBE, authenticated and run to completion, with
 * `--disallowedTools "*"` and a turn that explicitly asked the model to
 * ACTUALLY INVOKE Bash and show the raw output — the test the first two
 * runs were missing. Three turns, one process, one `session_id`,
 * `result_index: 0, 1, 2` — the multi-turn claim holds a THIRD time.
 *
 *   CONFIRMED: `--disallowedTools "*"` genuinely removes every built-in
 *   tool. All three `init` events reported `"tools":[]` — the CLI's own
 *   authoritative observable. Corroborating: asked to run `pwd` via
 *   Bash and show the raw output, the model replied it had no tool
 *   available and explicitly declined to invent one. Zero `tool_use`
 *   content blocks appear anywhere in the transcript — the model never
 *   attempted a call, not merely reported failing one.
 *
 *   OBSERVED in those probes: `"mcp_servers":[]` on all three `init` lines,
 *   and the probe's own MCP server never wrote its startup line — the
 *   process was never spawned. The version those probes ran on is not
 *   known. The 2.1.339 trial of 16 Dec 2026 saw `--safe-mode` switch MCP
 *   servers off on that version; without it the bridge connected.
 *
 * GETTING A FLAG RIGHT ONCE IS NOT THE FIX — a session with tools checks
 * every `init` event the command sends (`handleStreamLine`; see this
 * file's SECURITY CORRECTION section), as index.ts's `chat()` does. */
export const SESSION_TURN_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

/** The `.code` on the error a turn rejects with when
 * {@link SESSION_TURN_TIMEOUT_MS} runs out, so a caller (and the core's
 * `classifyLlmError`) can recognise that timeout structurally rather
 * than by message text. Distinct from the one-shot path's
 * `CLAUDE_CLI_IDLE_TIMEOUT`: that one measures silence, this one the
 * whole turn. */
export const CLAUDE_CLI_SESSION_TURN_TIMEOUT_CODE = 'CLAUDE_CLI_SESSION_TURN_TIMEOUT' as const;

/**
 * One entry from the terminal envelope's `permission_denials` array — a
 * field CONFIRMED to exist (the operator's own channel to the CLI; also
 * observed, always empty, in every real envelope this repo has captured),
 * but whose shape when POPULATED is UNCONFIRMED: this repository has never
 * seen a non-empty one. Rather than assume a field name and silently
 * mis-tag an existing `toolUses`/`toolResults` entry, each denial is kept
 * as `raw` — exactly what the CLI sent — plus a best-effort `toolName`
 * extracted by duck-typing over the field names most likely to carry it.
 * A caller that learns the real shape can read `raw` directly rather than
 * waiting on this file to model it.
 *
 * READ THIS ALONGSIDE `toolUses`, NEVER ALONE — an empty array here does
 * NOT mean "nothing was denied": a model can decline a tool in plain text
 * without ever attempting a call, which also leaves `permission_denials`
 * empty. So: both `toolUses` and this empty means no attempt was ever
 * made; a non-empty `toolUses` with this empty means every attempt
 * reached the bridge; a non-empty entry here means at least one attempt
 * was denied BEFORE it ever reached the bridge/executor — it will not
 * also appear in `toolUses`, because the bridge never saw it in the
 * first place.
 */
export interface PermissionDenial {
  /** The denial entry exactly as the CLI reported it. */
  raw: unknown;
  /** Best-effort extraction — see this interface's own doc comment.
   * `undefined` when none of the candidate keys held a non-empty string,
   * rather than a guessed value. */
  toolName?: string;
}

const PERMISSION_DENIAL_NAME_KEYS = ['tool_name', 'toolName', 'tool', 'name'] as const;

/** Turn the envelope's raw `permission_denials` (unknown shape, possibly
 * absent) into {@link PermissionDenial}s — never throws on a shape that
 * doesn't match what's expected; a non-array or missing value is simply
 * no denials, the same as an explicit empty array. */
function extractPermissionDenials(value: unknown): PermissionDenial[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    let toolName: string | undefined;
    if (entry && typeof entry === 'object') {
      for (const key of PERMISSION_DENIAL_NAME_KEYS) {
        const v = (entry as Record<string, unknown>)[key];
        if (typeof v === 'string' && v !== '') {
          toolName = v;
          break;
        }
      }
    }
    return { raw: entry, toolName };
  });
}

function abortReasonLocal(signal: AbortSignal): unknown {
  if (signal.reason instanceof Error) return signal.reason;
  if (signal.reason !== undefined) return new Error(String(signal.reason));
  return new DOMException('Aborted', 'AbortError');
}

function throwIfAbortedLocal(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw abortReasonLocal(signal);
}

/** Options for one turn on a held session — see `index.ts`'s `chat`
 * (session branch) / `chatWithToolLoop` (wave 3) for the two callers of
 * this. */
export interface SessionTurnOptions {
  session: ClaudeCliSessionHandle;
  systemPrompt: string;
  /** The flattened text of this round's ONE new message — never the
   * full conversation history (the session already holds that). */
  message: string;
  tools: ToolDef[];
  /** Required when `tools` is non-empty. */
  executor?: ToolExecutor;
  maxToolCalls: number;
  model?: string;
  signal?: AbortSignal;
}

/** Result of one turn on a held session. */
export interface SessionTurnResult {
  text: string;
  stopReason: string;
  /** Why the turn stopped; `'other'` when the result named no stop reason. */
  stopKind: StopKind;
  usage: ClaudeCliStreamResultEnvelope['usage'];
  modelUsage: ClaudeCliStreamResultEnvelope['modelUsage'];
  /** See {@link ClaudeCliStreamResultEnvelope.total_cost_usd}. */
  totalCostUsd: ClaudeCliStreamResultEnvelope['total_cost_usd'];
  /** See {@link ClaudeCliStreamResultEnvelope.session_id}. Shared across
   * every turn on this held session — surfaced for correlation only,
   * never used as `providerRequestId` (see `uuid`, below). */
  sessionId: ClaudeCliStreamResultEnvelope['session_id'];
  /** See {@link ClaudeCliStreamResultEnvelope.uuid} — the real per-turn-
   * unique id, when the CLI supplies one. This is what index.ts's
   * `shapeUsage()` uses for `providerRequestId` on the held-session
   * path; `undefined` when a particular turn's envelope doesn't carry
   * one, rather than falling back to the shared `sessionId`. */
  uuid: ClaudeCliStreamResultEnvelope['uuid'];
  toolUses: ToolUse[];
  toolResults: BridgeToolResult[];
  /** See {@link PermissionDenial}'s own doc comment for what this is and
   * — just as importantly — what an EMPTY array here does and does not
   * tell a caller. Never throws on its own; is_error remains the only
   * failure signal this file reads. */
  permissionDenials: PermissionDenial[];
  /** Proxy for "how many model iterations happened" — an observed count
   * of `assistant` stream events, not a count of separate calls this
   * function made (it made exactly one). */
  assistantEventCount: number;
}

/**
 * Run one turn on a held session — spawning or reusing the process
 * behind `options.session` (via `getOrCreateSession`, wave 2a), arming
 * the tool bridge (if `options.tools` is non-empty) for the caller's
 * executor, which runs only once the session's `init` has been checked
 * (`gateOnInitCheck`), writing the turn, and resolving once a terminal `result`
 * event arrives (or the per-turn watchdog / an abort fires first).
 */
export async function runSessionTurn(options: SessionTurnOptions): Promise<SessionTurnResult> {
  throwIfAbortedLocal(options.signal);
  if (options.tools.length > 0 && !options.executor) {
    throw new Error('claude-cli: runSessionTurn requires an executor when tools are supplied');
  }

  const session = await getOrCreateSession(options.session, {
    tools: options.tools,
    systemPrompt: options.systemPrompt,
    model: options.model,
  });

  // From here to `session.pending = …` below nothing awaits, so no `init` can
  // arrive between this check and the turn being registered.
  if (session.refusal) {
    session.refusalTaken = true;
    throw await session.refusal;
  }

  if (session.pending) {
    throw new Error(
      `claude-cli: session ${options.session.id} already has a turn in flight — a held session ` +
        'serves one turn at a time; await the previous call before starting another on the same handle.'
    );
  }

  // A session actively serving a turn is not idle, however long that
  // turn takes — cancel the idle countdown for its duration so it can
  // never compete with SESSION_TURN_TIMEOUT_MS (above) for the same
  // turn. Resumed in the `finally` once the turn settles, one way or
  // another.
  clearTimeout(session.idleTimer);

  let armed: ArmedTurnState | null = null;
  if (session.bridge && options.executor) {
    armed = session.bridge.arm(gateOnInitCheck(session, options.executor), options.maxToolCalls);
  }

  let envelope: { raw: ClaudeCliStreamResultEnvelope; assistantEventCount: number };
  try {
    envelope = await new Promise<{
      raw: ClaudeCliStreamResultEnvelope;
      assistantEventCount: number;
    }>((resolve, reject) => {
      const watchdog = setTimeout(() => {
        teardown();
        session.pending = null;
        void killHeld(session);
        HELD.delete(session.id);
        reject(
          Object.assign(
            new Error(
              `claude-cli: session ${session.id} timed out after ${SESSION_TURN_TIMEOUT_MS}ms waiting ` +
                'for a terminal stream-json "result" event. The streaming wire shape this adapter ' +
                'assumes is relayed from documentation, not confirmed against a real invocation (see ' +
                "this file's WIRE-SHAPE VERIFICATION HISTORY above) — this may mean the assumption " +
                "doesn't hold. Refusing rather than hanging; the held process has been killed."
            ),
            { code: CLAUDE_CLI_SESSION_TURN_TIMEOUT_CODE }
          )
        );
      }, SESSION_TURN_TIMEOUT_MS);
      if (typeof watchdog.unref === 'function') watchdog.unref();

      // Single teardown point every settlement path below calls —
      // idempotent, so call order never matters. See PendingTurn's own
      // doc comment for the full contract.
      const teardown = () => {
        clearTimeout(watchdog);
        options.signal?.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        teardown();
        session.pending = null;
        void killHeld(session);
        HELD.delete(session.id);
        reject(abortReasonLocal(options.signal!));
      };
      // getOrCreateSession, above, crosses an async boundary (an await,
      // even one that resolves in a single microtask tick) — a signal
      // aborted DURING that gap fires its 'abort' event before this
      // listener exists to hear it, and once fired that event never
      // fires again. Re-checking `.aborted` here, synchronously, before
      // subscribing is what catches that window; the entry-only
      // throwIfAbortedLocal call above only catches an abort that had
      // already happened before runSessionTurn was even called. This is
      // a DIFFERENT bug from the one `teardown` above fixes (that one is
      // about the listener outliving a turn that resolved some other way;
      // this one is about the listener not existing yet when an abort
      // fires early). Both involve this same `onAbort`, but they are not
      // the same defect.
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });

      session.pending = { resolve, reject, assistantEventCount: 0, watchdog, teardown };

      const line =
        JSON.stringify({ type: 'user', message: { role: 'user', content: options.message } }) +
        '\n';
      try {
        session.child.stdin.write(line);
      } catch (err) {
        teardown();
        session.pending = null;
        reject(
          new Error(
            `claude-cli: could not write to held session ${session.id}'s stdin — ` +
              `${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    });
  } finally {
    // The turn has settled, one way or another. Resume the idle
    // countdown from now — but only if the session is still the one
    // registered under this id: the watchdog / abort / process-death
    // paths inside the promise above already killed it and deleted it
    // from HELD, and rescheduling a timer nothing will ever look up
    // again would just leak it.
    if (HELD.get(session.id) === session && !session.closed) {
      scheduleIdleEviction(session);
    }
  }

  const parsed = envelope.raw;
  // CONFIRMED failure signal is `is_error`, never `subtype` — a real
  // observed envelope carried `subtype: "success"` (the CYCLE completed
  // normally) alongside `is_error: true` (the CONTENT is a failure, e.g.
  // an auth error). `subtype` is included in the message purely as
  // diagnostic text; do not read it as a second success/failure signal.
  if (parsed.is_error) {
    throw new Error(
      `claude-cli: session ${session.id} reported is_error: true (subtype=${parsed.subtype ?? 'unknown'})` +
        (parsed.result ? ` — ${parsed.result}` : '')
    );
  }

  return {
    text: typeof parsed.result === 'string' ? parsed.result : '',
    stopReason: parsed.stop_reason ?? 'end_turn',
    stopKind: anthropicStopKind(parsed.stop_reason ?? ''),
    usage: parsed.usage,
    modelUsage: parsed.modelUsage,
    totalCostUsd: parsed.total_cost_usd,
    sessionId: parsed.session_id,
    uuid: parsed.uuid,
    toolUses: armed ? armed.toolUses : [],
    toolResults: armed ? armed.toolResults : [],
    permissionDenials: extractPermissionDenials(parsed.permission_denials),
    assistantEventCount: envelope.assistantEventCount,
  };
}
