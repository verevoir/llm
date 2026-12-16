# @verevoir/llm

Provider-agnostic LLM call surface with token + cost accounting. The core export
holds the contract and shared types; provider SDK adapters live in subpaths so
consumers only pay for the SDK they actually use.

## Status

Pre-stable: the `0.x` line communicates that the API surface can shift before
`1.0`. Track the current version and release history in the repo's
[CHANGELOG](./CHANGELOG.md). Bumps to `1.0` follow validation by the first
real consumer.

## Install

```bash
npm install @verevoir/llm @anthropic-ai/sdk
```

Each provider SDK is an **optional peer dependency** — install only the SDK(s)
that match the subpath(s) you import.

## Quickstart (Anthropic)

```ts
import { anthropic } from '@verevoir/llm/anthropic';

const reply = await anthropic.chat({
  systemPrompt: 'You are a helpful assistant.',
  turns: [{ role: 'user', content: 'Hello' }],
  // Pass NOTHING when auth is ambient: it resolves from the environment —
  // CLAUDE_CODE_OAUTH_TOKEN (subscription) preferred, else ANTHROPIC_API_KEY.
  // Pass `apiKey` ONLY to force a specific key (BYOK); an explicit key here
  // short-circuits the OAuth preference.
  modelClass: 'reasoning',
});

console.log(reply.content);
// reply.usage → { provider, model, direction, inputTokens, outputTokens, ... }
// reply.stopReason → 'end_turn' (the provider's own word)
// reply.stopKind → 'finished' (the same, across providers)
```

### Why a reply stopped

`chat()` and `chatWithTools()` report why the reply stopped twice. `stopReason`
is the provider's own word, as each adapter has always reported it. `stopKind`
maps that word to a `StopKind` you can branch on whatever the provider:
`'finished'` | `'max_tokens'` | `'tool_use'` | `'stop_sequence'` | `'refused'`
(the provider stopped for a content or safety policy) | `'other'`.

| Adapter                                             | `finished`  | `max_tokens`                             | `tool_use`                    | `stop_sequence` | `refused`                                                                         |
| --------------------------------------------------- | ----------- | ---------------------------------------- | ----------------------------- | --------------- | --------------------------------------------------------------------------------- |
| `/anthropic`, `/vertex`, `/claude-cli`              | `end_turn`  | `max_tokens`                             | `tool_use`                    | `stop_sequence` | `refusal`                                                                         |
| `/samba`, `/mistral`, `/vertex-openai`, `/deepseek` | `stop`      | `length`                                 | `tool_calls`, `function_call` |                 | `content_filter`                                                                  |
| `/google`                                           | `STOP`      | `MAX_TOKENS`                             | `STOP` with function calls    |                 | `SAFETY`, `RECITATION`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII`, `IMAGE_SAFETY` |
| `/openai` (`stopReason` is the response `status`)   | `completed` | `incomplete`, reason `max_output_tokens` |                               |                 | `incomplete`, reason `content_filter`                                             |

Any other word is `'other'`, the empty string and a word the adapter does not
know included: Anthropic's `pause_turn`, for instance, and every other
`status` on `/openai`. A refusal the OpenAI Responses API returns as an output
item on a `completed` response is `'finished'`. On `/claude-cli` a result that names no stop reason has `stopReason` `'end_turn'`, which that adapter gives when none is named, and `stopKind` `'other'`. An `EmptyResponseError` carries
the same `stopReason` and `stopKind` as the reply that had no text.

### A reply sent whole, not streamed

`stream: false` asks for the reply as one whole response instead of a stream,
for a proxy or transport that does not carry server-sent events. The default,
`true`, streams.

- **Where.** `@verevoir/llm/anthropic` and `/vertex` act on it, on `chat`,
  `chatWithTools` and every call `chatWithToolLoop` makes. `/claude-cli`
  accepts and ignores it, as it does `maxTokens`; so does every other adapter.
- **The same reply.** The response is read exactly as a stream's final message
  is: the same text, tool calls, `stopReason`, `stopKind` and usage, the
  five-minute / one-hour cache-write split included, and the same span.
- **The timeout.** Each whole request is given `wholeRequestTimeoutMs`, a
  whole number of milliseconds from 1 to 2147483647 (the longest a Node timer
  holds), when the call sets it, and otherwise the SDK's own default request
  timeout (`DEFAULT_TIMEOUT` of the route's client class, read from the SDK).
  Any other value is refused, with an error naming the option, before anything
  is sent; so is a `stream` that is not a boolean. A stream takes no notice of
  the option: it is not given it, and its value is not read. The SDK refuses
  an unstreamed request whose `max_tokens` it expects to take longer than ten
  minutes only when the call gives no timeout; a whole request always has one,
  so that refusal does not happen (`src/anthropic-sdk-whole-request.test.ts`
  holds this of the real clients). A reply that may take longer than the
  default should be streamed or given a longer `wholeRequestTimeoutMs`.

- **Retries.** A whole request is retried by the policy below exactly as a
  stream is. One that times out is sent again at once, at most
  `TIMEOUT_RETRIES` times (`src/retry-policy.ts`), so one that is never
  answered is given up after `1 + TIMEOUT_RETRIES` requests, each run to its
  timeout.
- **Abort.** `abortSignal` is handed to the whole request itself: an abort ends
  it in flight, it is not sent again, and the call rejects with the signal's
  own `reason`, with no usage recorded, though the provider may bill what it
  generated before the abort. A stream is not handed the signal (see "An
  abort" below). On `/anthropic`, streamed or whole, once the signal is
  aborted a call that fails is not moved from the subscription token to the
  metered key, whatever the failure's text: it rejects with the error that
  ended it, the signal's `reason` or the request's own failure.
- **`providerRequestId`** is the response's `request-id` header, which the SDK
  gives on a whole response as on a stream; the message id when there is none.
  The message id is the span's `gen_ai.response.id`.
- **`onProgress`** needs the stream to report live. With `stream: false` it is
  called once the reply has arrived, once for each `report_progress` call the
  reply holds.

## Why subpaths

The core export (`@verevoir/llm`) carries provider-agnostic types — `TokenUsage`,
`PerModelUsage`, `ModelClass`, the `chat()` contract, cost-accounting helpers.
Each adapter lives under its own subpath so the unused provider SDK never
enters the consumer's bundle:

| Subpath                       | SDK dep                         | Status                  |
| ----------------------------- | ------------------------------- | ----------------------- |
| `@verevoir/llm`               | none                            | shipped                 |
| `@verevoir/llm/anthropic`     | `@anthropic-ai/sdk`             | shipped                 |
| `@verevoir/llm/vertex`        | `@anthropic-ai/vertex-sdk`      | shipped                 |
| `@verevoir/llm/vertex-openai` | `openai`, `google-auth-library` | shipped                 |
| `@verevoir/llm/google`        | `@google/genai`                 | `chat()` only (`0.4.0`) |
| `@verevoir/llm/openai`        | `openai`                        | `chat()` only (`0.5.0`) |
| `@verevoir/llm/deepseek`      | `openai`                        | `chat()` only (`0.6.0`) |
| `@verevoir/llm/samba`         | `openai`                        | shipped                 |
| `@verevoir/llm/mistral`       | `openai`                        | shipped                 |
| `@verevoir/llm/claude-cli`    | none (spawns `claude -p`)       | shipped (`chat()` only) |
| `@verevoir/llm/catalog`       | none                            | shipped                 |

Multi-provider deployments depend on the same `chat()` contract; consumers
switch backends by importing a different subpath, not by changing call sites.

**`claude-cli` idle timeout.** Every fresh-spawn `chat()` call through
`@verevoir/llm/claude-cli` is bounded by an IDLE-output timer, not a wall-clock
one: the timer resets on every chunk of stdout/stderr the `claude` process
writes — including a running tool call's own stream-json output — so a call
that is genuinely working is never killed by this regardless of total
runtime; only real silence is. Default 10 minutes; override per call with
`idleTimeoutMs`, or process-wide with `CLAUDE_CLI_IDLE_TIMEOUT_MS`
(milliseconds). On expiry the process is killed and the call rejects with an
`Error` carrying `.code === 'CLAUDE_CLI_IDLE_TIMEOUT'` and `.timeoutMs`.

**`claude-cli` environment.** The child `claude` sees only `PATH`, `HOME`, `TMPDIR`, `CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_CONFIG_DIR` (a path, not a secret; see the CHANGELOG `SECURITY:` entry for 0.36.0); nothing else is passed through.

**`claude-cli` system prompt.** The system prompt reaches `claude` as
`--system-prompt-file <path>`, never as an argument, on single calls and held
sessions alike. A command line has a size limit (on macOS 1 MiB for the arguments
and environment together, on Linux 128 KiB for one argument) past which the spawn
fails with `E2BIG`; a file also keeps the prompt out of `ps`. The file is in a
directory of its own under the OS temporary directory (`TMPDIR`), directory `0700`
and file `0600`, and is removed when the command has exited (an abort or idle
timeout rejects the call before that). It holds the prompt in plain text until
then, and is left behind if the host process is killed, crashes or ends before it
has seen the command exit. If it cannot be written, no command is started and the call
fails with `could not run the claude CLI — could not write the system prompt file
under …`: make `TMPDIR` a writable directory with free space. If it cannot be
removed, the call's outcome is unchanged and a warning names the directory to
delete.

**`claude-cli` held session with tools.** A held session that has tools (the
caller's, through the embedded bridge) is given exactly those tools and is
checked to have been (every `init` the command sends is checked). It is spawned
with:

| Flag                                     | Admits or excludes                                                                        |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- |
| `--tools ""`                             | excludes every built-in tool (on 2.1.339; the 0.26.3 correction saw it read as "not set") |
| `--allowedTools` naming each bridge tool | admits the bridge's tools without a prompt                                                |
| `--setting-sources project`              | meant to exclude user and local settings, hooks, permissions and plugins (unconfirmed)    |
| `--strict-mcp-config`, `--mcp-config`    | admits only the bridge as an MCP server                                                   |
| `--no-session-persistence`               | asks the command to keep no session history (its effect is not observed here)             |
| no `--safe-mode`                         | on 2.1.339 it switches the bridge off, so it is left out                                  |

and its working directory is the system prompt file's own `0700` directory,
which holds nothing else for `project` settings to load. A session with no tools
has the single-shot flags and the temporary directory, and is not checked. The
evidence for the flags other than the naming of several tools is a trial of `claude` 2.1.339 on 16 Dec 2026, which read
the `tools` and `mcp_servers` of the command's `init` event under four flag
sets (three of which are recorded in the story and named here: the library's
flags, those without `--safe-mode`, and the set above), and the opt-in live test
`src/claude-cli/session.integration.test.ts` (`RUN_CLAUDE_CLI_INTEGRATION_TEST=1`).
That `--allowedTools` admits two names given this way rests on a second trial,
outside this repository, on 16 Dec 2026: one turn through the library as built
at this base, on claude 2.1.339, with a session declaring two tools; the init
event listed exactly the two, and the model called each. And on the live test's
two-tool case (case 1b in the same file).

**What a flag of the command does has changed between its versions more than
once** (`--tools ""` read as "not set" on the version of the 0.26.3 correction; on 2.1.339 `--disallowedTools "*"`
removes an MCP server's tools and `--safe-mode` switches MCP servers off), so
the flags are the means and the check is what is trusted. Every `system`/`init`
event the command sends is compared, by the names in `tools`, with the expected
`mcp__llm-tools__<tool>` names as a set, and the first turn must be preceded by
one; one more, one fewer, or an `assistant` or `result` event or a tool call
before any `init`, fails the turn (see "What is new on a thrown error", under Failures) and
ends the process. No tool call runs before the first `init` check has passed or
after the session has been refused. Such a call is answered `isError` with a
fixed text and never reaches the executor. Any close of the session disarms the
bridge at once, and only an executor already started completes. A later turn with no fresh `init` is not refused, as the tool
set is fixed at spawn. There is no retry and no fallback to other flags.

**What the machine's own configuration can still do.** User and local settings,
with their hooks, permissions and plugins, are meant to be excluded by
`--setting-sources project`. That is unconfirmed: the trial read only the
`tools` and `mcp_servers` of the `init` event, and the opt-in live test plants
a user hook and a user `deny` permission (not a plugin) and has to be run to
confirm it. Project settings are looked for in the session's own empty `0700`
directory; the live test also plants some in the parent directory, which cannot
show that the command ever looks there. The one exception is managed policy
settings, which can carry hooks:
the command is not known to offer a flag that skips them, and skipping an
administrator's enforced policy would defeat it. User memory
(`~/.claude/CLAUDE.md`), CLAUDE.md files in parent directories, user skills and
custom commands may load; they add text, not tools, and a tool any of them
brought would fail the check. An MCP server that
declares no tools is excluded by `--strict-mcp-config` and not checked at run
time.

## Naming a model

Every call takes a `modelClass` (`'reasoning' | 'drafting' | 'extraction'`,
default `'reasoning'`), which the adapter resolves to its own current model id.
A call may also carry `model`, an exact model id:

```ts
import { samba } from '@verevoir/llm/samba';

const reply = await samba.chat({
  systemPrompt: '...',
  turns: [{ role: 'user', content: '...' }],
  model: 'DeepSeek-V3.2',
});
// reply.usage.model → 'DeepSeek-V3.2'
```

- **Which adapters act on it.** `@verevoir/llm/anthropic`, `/vertex`,
  `/vertex-openai`, `/samba` and `/mistral` send `model` when it is set, on
  `chat`, `chatWithTools` and every call `chatWithToolLoop` makes, including
  the loop's final call after the iteration cap. `/deepseek` does so on `chat`,
  the one call it exports.
  `/claude-cli` hands it to the CLI as `--model`, on `chat` and
  `chatWithToolLoop`. `/openai` and `/google` accept `model` and ignore it:
  they send their own id for the `modelClass`.
- **The id is sent exactly as given.** It is not looked up in the model
  catalogue, so a family name or other alias is not resolved to a current id,
  and nothing checks that the provider serves the model. A name the provider
  does not know fails as that provider's own error.
- **Without `model`**, the adapter sends its id for the `modelClass`
  (`models[modelClass]`); `/claude-cli`, which has no catalogue, leaves the
  choice to the CLI; `/vertex-openai`, which has no catalogue either, refuses
  the call.
- **Usage and spans report the id that was sent.** `TokenUsage.model`, the
  `ModelSpan` and the OpenTelemetry span's request model all carry it.
  `TokenUsage.direction` is the `modelClass` the call asked for (`'reasoning'`
  when none was given), whether or not the named model belongs to that class.
- **Cost.** The cost API looks a usage record up by the model name it carries;
  a name the price book cannot match is reported as `unpriced`.

## Failures

A failed call rejects with what it always rejected with: the provider SDK's own
error, or this library's own plain `Error`. To find out what went wrong without
knowing which provider answered, pass the caught error to `classifyLlmError`:

```ts
import { classifyLlmError } from '@verevoir/llm';

try {
  await anthropic.chat({ systemPrompt, turns });
} catch (err) {
  const { kind, retryable } = classifyLlmError(err);
  // kind: 'authentication' | 'permission' | 'rate-limited' | ...
  // retryable: may a later attempt succeed?
  // err is untouched: err.status, err.message and instanceof still work.
}
```

- **It returns a plain `LlmFailure` object, `{ kind, retryable }`.** Nothing is
  thrown as one, and the error you pass in is only read, never wrapped or
  changed.
- **`kind`** is one of a closed union, `LlmErrorKind` (table below).
- **`retryable`** says whether a later attempt at the same call may succeed. It
  does not say how long to wait, and the adapter has already made its own
  retries (three, with backoff, on the API adapters) before the error reaches
  you. What is retried is set out [below](#retries).

| `kind`            | Recognised by                                                                                                                                             | `retryable` |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `authentication`  | HTTP status 401                                                                                                                                           | no          |
| `permission`      | HTTP status 403                                                                                                                                           | no          |
| `rate-limited`    | HTTP status 429; or, with no status, error type `rate_limit_error`                                                                                        | yes         |
| `overloaded`      | HTTP status 529; or, with no status, error type `overloaded_error`                                                                                        | yes         |
| `unavailable`     | Any other HTTP 5xx; or, with no status, error type `api_error` or an SDK `APIConnectionError`                                                             | yes         |
| `invalid-request` | Any other HTTP 4xx                                                                                                                                        | no          |
| `timeout`         | HTTP status 408; or, with no status, error type `timeout_error` or an SDK `APIConnectionTimeoutError`; a `claude-cli` idle or turn timeout, by its `code` | yes         |
| `empty-response`  | An `EmptyResponseError`: the call succeeded but `chat()` got no text back                                                                                 | no          |
| `other`           | Anything else, including every shape not listed above                                                                                                     | no          |

Read in this order, first match wins: the `EmptyResponseError` class; a `code`
of `CLAUDE_CLI_IDLE_TIMEOUT` or `CLAUDE_CLI_SESSION_TURN_TIMEOUT`; the numeric
`status` on the SDK's error (a status that is not a number is never coerced);
the string `type` the Anthropic SDK puts on an error that arrives part-way
through a streamed response, where there is no failing status to read; the
class names the Anthropic and OpenAI SDKs give a request that never got a
response. The error's message text is never read. You can also call it on an
error from your own SDK call.

**What is new on a thrown error.** Thrown errors are otherwise unchanged; these
are the additions:

- **`EmptyResponseError`.** When `chat()` gets no text back, the error is now an
  instance of this exported class (`extends Error`) where it was a plain
  `Error`. Its `message` is exactly what it was
  (`<provider>.chat: response had no text content (…)`, with the finish reason)
  and its `name` is still `Error`, so `instanceof Error`, a message match and a
  logged error all read as before. It also carries the reply's `stopReason` and
  `stopKind` (see [Why a reply stopped](#why-a-reply-stopped)); one built with
  only a message holds `''` and `'other'`.
- **A `code` on the `claude-cli` held-session turn timeout.** That error now
  carries `.code === 'CLAUDE_CLI_SESSION_TURN_TIMEOUT'` (exported from
  `@verevoir/llm/claude-cli` as `CLAUDE_CLI_SESSION_TURN_TIMEOUT_CODE`),
  alongside its unchanged message. The idle timeout already carried
  `CLAUDE_CLI_IDLE_TIMEOUT`.
- **`CLAUDE_CLI_SESSION_TOOLS_MISMATCH` on a held session with tools.** When the
  command's `init` event did not list exactly the declared tools, the turn
  rejects with an `Error` whose `.code` is that (exported from
  `@verevoir/llm/claude-cli` as `CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE`, with
  the type `ClaudeCliSessionToolsMismatchError`). It carries `cliVersion`
  (`undefined` when `claude --version` could not be read; the message then says
  `unknown`), `unexpectedTools` (whatever the command listed that was not
  declared, such as `Bash` or `mcp__other__x`; escaped in the message, raw in
  the field), `missingTools` (declared, as `mcp__llm-tools__<tool>`), and
  `reason`, one of four, each with its own remedy in the message:
  `'tools-mismatch'` (an `init` listed other tools), `'init-unreadable'` (an
  `init` came but its `tools` could not be read), `'failed-before-init'` (a
  `result` with `is_error: true` came before any `init`, likely a start-up or
  login failure: check that `claude` runs and is logged in from the same
  environment) and `'no-init'` (any other `assistant` or `result`, or a tool call,
  came before any `init`; such a call, like any after the session has been
  refused, is answered `isError` and never reaches the executor). None repeats the command's own text. A process that exits
  before sending any event keeps its own error, which names the exit code or
  signal. The error is not retryable. For `'tools-mismatch'`, `'init-unreadable'`
  and `'no-init'` the remedy is to use a `claude` version the check passes on,
  or report the version and lists. A tool name the command would list under a
  different spelling than `mcp__llm-tools__<tool>` fails the check, closed. A
  mismatch found while no turn is waiting is logged with the code, the session
  id and the `reason` only. The call that was still starting the session when
  the `init` arrived gets the same error (and nothing is logged); a later call
  on the handle starts a new process, which is checked afresh.

What cannot be told apart:

- **Overload** is its own kind only on Anthropic (529). The other providers
  report it as an ordinary 5xx, which is `unavailable`.
- **A network failure or timeout on Google** is `other`: that SDK throws the
  platform's own fetch error, with no status and no class of its own.
- **`claude-cli`** reports most failures only as free text, so everything except
  its two timeouts is `other` — a login failure included, and a tool-set
  mismatch, which a program tells apart by its `code`. The text is the
  error's own `message`, as it always was.
- **A 4xx is `invalid-request` whatever its cause** — a malformed request, an
  unknown model and an over-long prompt are not distinguished.
- **An abort.** A call cancelled through `abortSignal` rejects with the signal's
  own `reason` (or an `AbortError` when it has none), which is `other`. There is
  no `aborted` kind: you hold the signal, so `signal.aborted` already tells you.
- **The library's own argument and configuration checks** — no turns, no tools,
  a missing API key, an `UnsupportedContentBlockError` — are `other` too.

### Retries

Every adapter that sends through a provider SDK with retries of its own retries
by one policy, the library's own: `@verevoir/llm/anthropic` and `/vertex`
(the Anthropic SDK), and `/openai`, `/deepseek`, `/samba`, `/mistral` and
`/vertex-openai` (the `openai` SDK). The SDK's own retries are off on their
clients (`maxRetries: 0`), so a failed request is retried in one place only, and
the policy retries everything either SDK's own rule retries. The two that remain
stand apart: `/google` has retries of its own (three, on the same waits, for a
429, 500, 503 or a transient gRPC error, with no abort during a wait, and
ignoring `maxRetries`), and `/claude-cli` makes none (and ignores `maxRetries`).

The table and the figures of the four rules are for a call that leaves
`maxRetries` out; what a call that gives it is held to is under **The bounds**.

| A request that fails with                                                  | Is sent       |
| -------------------------------------------------------------------------- | ------------- |
| HTTP 408, 409 or 429                                                       | up to 4 times |
| Any HTTP status of 500 or above (500, 502, 503, 504, Anthropic's 529, …)   | up to 4 times |
| A connection failure (the SDK's `APIConnectionError`)                      | up to 4 times |
| A request timeout (the SDK's `APIConnectionTimeoutError`), see below       | up to 3 times |
| Any status, with the response header `x-should-retry: true`                | up to 4 times |
| An error event part-way through a streamed answer, by its type, see below  | up to 4 times |
| A message naming a 429, 500, 502 or 503 (`rate limit`, …), see below       | up to 4 times |
| Any status, with the response header `x-should-retry: false`               | once          |
| Any other 4xx (400, 401, 403, 404, 422, …), without `x-should-retry: true` | once          |
| Anything else                                                              | once          |
| Any of the above, once `abortSignal` is aborted                            | not again     |

The policy is four rules, each true of every call (in `chatWithToolLoop`, of
each request of the loop separately):

1. **Requests.** A request is sent once and, while it keeps failing in a retried
   way, up to 3 times more: 4 requests at most, whatever the failures.
2. **Waits.** A failure that is not a request timeout is retried after the next
   unused wait, in order: 5 seconds, then 30, then 120.
3. **A request timeout** is retried at once, with no wait, and at most 2 of a
   call's retries follow a timeout. A request the SDK gave up waiting on has
   already run to the SDK's request timeout, 10 minutes by default, which these
   adapters do not change except for a whole request given
   `wholeRequestTimeoutMs`.
4. **Nothing else** is retried, and an abort ends a wait and stops retrying.

- **`maxRetries`** (`ChatOptions.maxRetries`) lets a call ask for fewer retries:
  a whole number from 0 to 3, and 3 when left out, the whole list of waits.
  N retries are made after the first N waits (`maxRetries: 2`
  waits 5 seconds, then 30), and the retries after a request timeout are capped
  by it too. Any other value (below 0, above 3, not a whole number, `NaN`) is
  refused with a `RangeError` naming the option, before anything is sent. It
  counts the library's retries: the provider SDK's own `maxRetries` stays 0.
  It is honoured by `/anthropic`, `/vertex`, `/openai`, `/deepseek`, `/samba`,
  `/mistral` and `/vertex-openai`, on `chat`, `chatWithTools` and every
  request of `chatWithToolLoop`, its final call included. `/google` and
  `/claude-cli` accept it and ignore it.
- **The bounds.** From the rules, a call that leaves `maxRetries` out, whatever
  mix of failures it meets, makes at most 4 requests, waits at most 155 seconds
  in all (2 minutes 35 seconds), and meets at most 3 request timeouts. Each is
  reached. Its request that fails every time with a status or a connection
  failure is given up after 4 requests and 155 seconds of waiting, plus the time
  the requests themselves take; one that is never answered is given up after 3
  requests and 30 minutes, with no waiting between them. A call that gives
  `maxRetries` N makes at most 1 + N requests, waits in all at most the first N
  waits of the list, and meets at most 1 + min(2, N) request timeouts, so its
  request that is never answered is given up after that many requests.
- **`onRetry`** is called once before each retry, with `attempt` counting from
  1, `maxAttempts` (the most retries a call makes: 3), or the call's `maxRetries`
  when it gives one, `delayMs` (the wait; 0
  after a request timeout) and a `reason`. Every request
  after the first is preceded by one `onRetry` call.
- **An abort.** Once `abortSignal` is aborted no request is started. Aborted
  before the first request, the call sends nothing. Aborted during a wait, the
  wait ends at once. Aborted while a whole request (`stream: false`) is in
  flight on `/anthropic` or `/vertex`, that request ends at once, as the signal
  is handed to it. Aborted while any other request is in flight, that request is
  not cut short, because the signal is not handed to the SDK: if it succeeds, `chat`
  and `chatWithTools` return its reply and `chatWithToolLoop` stops before its
  next request; if it fails in a retried way it is not sent again and `onRetry`
  is not called. A request that is never answered can therefore run for up to
  the SDK's request timeout after the abort. In each case the call rejects with
  the signal's own `reason` (or an `AbortError` when it has none), which
  `classifyLlmError` calls `other`.
- **`x-should-retry`** is read as both SDKs read it: `true` and `false` decide,
  whatever the status; any other value is ignored.
- **Anthropic and Vertex AI: a streamed answer that fails part-way.** Every
  request `/anthropic` and `/vertex` make is streamed, unless the call gives
  `stream: false` (see "A reply sent whole, not streamed"). A stream can open with a
  200 and then report an error event, which has no status: it is retried when
  its type is `overloaded_error`, `rate_limit_error`, `api_error` or
  `timeout_error`, the types `classifyLlmError` calls `retryable`, and sent once
  for any other type. The answer is read only from a stream that completed, so a
  retry never repeats or adds to text the failed stream had delivered. One thing
  can arrive twice: a progress report (`onProgress`) the failed stream had
  completed is reported when it completes, and the retry may report it again. A
  stream that is cut off with no error event is not retried: the SDK reports it
  with no status, type or connection class, and `classifyLlmError` calls it
  `other`.
- **Anthropic's 529** (overloaded) is retried as a status of 500 or above; the
  `reason` given to `onRetry` reads `Anthropic server error (529)`.
- **Agreement with `classifyLlmError`.** A connection failure and a timeout are
  recognised by the same SDK class names, and a stream's error event by the
  same types. Every SDK error it calls `retryable` is retried here; a 409 is
  retried too, as each SDK's own rule retries it, though it is `invalid-request`
  there.

**Known difference from the SDKs' own retries: `Retry-After` is not honoured.**
An SDK's own retries wait as a `Retry-After` or `retry-after-ms` header asks;
this policy waits its fixed 5, 30 and 120 seconds whatever the response says.
The SDKs' own waits are also shorter (from half a second, to eight at
most): the 5, 30 and 120 seconds are the library's waits for a provider outage,
applied as they stand to connection failures and to every retried status, and
not tuned for those.

**A message can still cause a retry.** An error whose message names a 429, 500,
502 or 503 is retried even when its status is one the policy does not retry: a
400 whose message says `rate limit`, or holds the number `500`, is sent four
times. This rule is older than 0.43.0 and is unchanged by it.

Before 0.43.0 only `/vertex-openai` had the SDK's retries off, and the policy
retried 429, 500, 502 and 503 only. On the other four the SDK retried too, twice
per attempt, so a status both layers retried reached the provider up to twelve
times, with `onRetry` told of three.

Before 0.44.0 `/anthropic` and `/vertex` were in the same position: the library
retried 429, 500, 503 and 529 only, the SDK retried too, twice per attempt, and
a status both layers retried reached the provider up to twelve times, with
`onRetry` told of three. An abort did not end a wait on these two.

## Provider endpoints & routing

Every adapter authenticates with `<PROVIDER>_API_KEY` and can be pointed at a
different endpoint with `<PROVIDER>_BASE_URL` — a gateway, proxy, regional, or
self-hosted endpoint — without a code change:

| Provider        | Key env                             | Base-URL override                     |
| --------------- | ----------------------------------- | ------------------------------------- |
| OpenAI          | `OPENAI_API_KEY`                    | `OPENAI_BASE_URL`                     |
| Anthropic       | `ANTHROPIC_API_KEY`                 | `ANTHROPIC_BASE_URL`                  |
| Google (Gemini) | `GEMINI_API_KEY` / `GOOGLE_API_KEY` | `GEMINI_BASE_URL` / `GOOGLE_BASE_URL` |
| Mistral         | `MISTRAL_API_KEY`                   | `MISTRAL_BASE_URL`                    |
| DeepSeek        | `DEEPSEEK_API_KEY`                  | `DEEPSEEK_BASE_URL`                   |
| SambaNova       | `SAMBA_NOVA_API_KEY`                | `SAMBA_NOVA_BASE_URL`                 |

**Anthropic — subscription OAuth, preferred over the metered key.** When
`CLAUDE_CODE_OAUTH_TOKEN` is set (a Claude subscription token from
`claude setup-token`), the Anthropic adapter authenticates with it as a bearer
token — the same credential the Claude Code CLI and the CI review gate use —
instead of billing `ANTHROPIC_API_KEY`. Precedence: an explicit per-call `apiKey`
(BYOK) → `CLAUDE_CODE_OAUTH_TOKEN` → `ANTHROPIC_API_KEY` (the metered key is only
the fallback, used when not already authenticated). The subscription token
requires an `anthropic-beta` flag and a Claude-Code system identity on each
request; both are sent automatically and are overridable via
`ANTHROPIC_OAUTH_BETA` / `ANTHROPIC_OAUTH_SYSTEM` should Anthropic revise them.

The override is keyed by **provider/endpoint, not model**: running DeepSeek-V3
_via SambaNova_ uses `SAMBA_NOVA_*`, not `DEEPSEEK_*`. Setting only
`OPENAI_BASE_URL` (no key) is treated as a **keyless local endpoint** (LM Studio
/ Ollama / vLLM) — the generic OpenAI client builds with a placeholder key and
routing counts it usable. Hosted providers (Anthropic, Gemini, SambaNova,
Mistral, DeepSeek) always need their key; a base-URL override alone does not make
them configured.

Because the same model family is served by several providers, **routing**
resolves a desired model to a concrete provider:

- `providersForFamily(family)` — which providers serve a family.
- `isProviderConfigured(provider)` / `configuredProviders()` — which have a
  usable credential right now.
- `resolveModel({ family?, modelClass?, configuredOnly?, prefer? })` — pick one:
  cheapest configured by default, or by explicit `prefer` order; `null` on no
  match.
- `resolveModelByTerm(term, opts?)` — resolve a loose term (`"deepseek"`) or an
  exact family/id to a catalog entry (exact wins over substring).
- `modelConnection(term, opts?)` — a ready OpenAI-compatible connection
  `{ provider, modelId, baseUrl, apiKey }` for a resolved term, so a config can
  name a model by family and bind it to a real endpoint + current version.
  `null` for an SDK-only provider (Anthropic / Gemini).

Routing sees only providers whose subpath has been imported (same as the model
catalog).

## Claude on Google Cloud Vertex AI

`@verevoir/llm/vertex` is the Anthropic adapter with a different client: an
`AnthropicVertex` from `@anthropic-ai/vertex-sdk`, an optional peer that only
this subpath imports. It exports `chat`, `chatWithTools`, `chatWithToolLoop`
and `PROVIDER`, plus the namespaced `vertex`.

```bash
npm install @verevoir/llm @anthropic-ai/vertex-sdk
```

Those two are the whole install for this route. `@anthropic-ai/vertex-sdk`
declares `@anthropic-ai/sdk` and `google-auth-library` as dependencies of its
own, so neither is installed separately, and this subpath imports no other
provider SDK. `@opentelemetry/api` is a required peer of `@verevoir/llm` on
every route: npm installs it with the line above, and a package manager that
does not install peers needs it named.

```ts
import { vertex } from '@verevoir/llm/vertex';

// ANTHROPIC_VERTEX_PROJECT_ID and CLOUD_ML_REGION are set in the environment.
const reply = await vertex.chat({
  systemPrompt: 'You are a helpful assistant.',
  turns: [{ role: 'user', content: 'Hello' }],
  modelClass: 'reasoning',
});
```

The requests are the ones `@verevoir/llm/anthropic` sends on an API key, built
by the same code: the same system and message blocks, the same cache breakpoints
for each `cache` value (`'none' | 'default' | 'prefix'`), the same tool loop and
retries, `image` / `document` content blocks included. What differs:

- **Credentials.** Authentication is a fixed token when
  `ANTHROPIC_VERTEX_ACCESS_TOKEN` is set (below), and otherwise Google Cloud's
  standard credentials flow, run by the Vertex SDK. There is no API key: a
  per-call `apiKey` is refused with a plain error, and `ANTHROPIC_API_KEY` and
  `CLAUDE_CODE_OAUTH_TOKEN` are never read, so the direct adapter's
  subscription-token identity and its fallback to the metered key do not exist
  on this route.
- **Project and region.** `ChatOptions` has no field for them; they come from
  the environment variables the Vertex SDK itself reads,
  `ANTHROPIC_VERTEX_PROJECT_ID` and `CLOUD_ML_REGION`, read on each call. If
  either is unset or blank the call is refused before anything is sent, with a
  plain error that names the variable and no value
  (`No Vertex AI region: set CLOUD_ML_REGION.`, and the same for the project).
  One client is kept and reused for as long as these two and the two settings
  below stay the same.
- **Another address, and a fixed token.** Two more environment variables, also
  read on each call:

  | Variable                        | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
  | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `ANTHROPIC_VERTEX_BASE_URL`     | The address requests go to — a gateway, a proxy, a local stand-in — version segment included. The Vertex SDK adds `/projects/<project>/locations/<region>/publishers/anthropic/models/<model>:streamRawPredict` after it. Like the other base-address overrides, its form is not checked. **With no fixed token set, the Google Cloud access token from the standard credentials flow is sent to this address.**                                                                                                                                      |
  | `ANTHROPIC_VERTEX_ACCESS_TOKEN` | A fixed access token. Every request carries `Authorization: Bearer <token>` as its only auth header, and no Google Cloud credential is looked for. **The library only forwards the token, so it is as long-lived as whoever issued it made it.** Set but blank, or holding a character outside printable ASCII (a newline, a control character), it is refused before any client is built, with a plain error that names the variable. The token appears in no error the library throws, no log line and no span. Not set, the credentials flow runs. |

  Project and region are required with either, as both are in the path; a
  stand-in takes any plain value. `route` is `'google-cloud'`. With neither
  set the client is built exactly as above, and the Vertex SDK picks the
  address from the region, in its constructor:

  ```js
  case 'global':
      baseURL = 'https://aiplatform.googleapis.com/v1';
  case 'us':
      baseURL = 'https://aiplatform.us.rep.googleapis.com/v1';
  case 'eu':
      baseURL = 'https://aiplatform.eu.rep.googleapis.com/v1';
  default:
      baseURL = `https://${region}-aiplatform.googleapis.com/v1`;
  ```

  (`@anthropic-ai/vertex-sdk` 1.1.3, `client.mjs`, its `break`s left out).

- **Model names.** The name is sent exactly as given: `model` when set,
  otherwise the Anthropic catalogue's id for the `modelClass`. There is no
  mapping to Vertex AI's names. Where Vertex AI names a model differently, pass
  that name as `model`.
- **Usage and cost.** `TokenUsage` carries the same figures as the direct
  route, including cache writes, cache reads and the five-minute / one-hour
  cache-write split. `provider` is `'vertex'` and `route` is `'google-cloud'`.
  The price book has no entry of its own for provider `vertex`: it looks a
  usage up by exact model name, then by `vertex/<model>`, so a call is priced
  only if the name sent has an entry, and at that entry's rates; any other name
  is `unpriced`. Pricing Vertex calls is the caller's concern.
- **Failures.** The Vertex SDK throws the Anthropic SDK's own error classes, so
  `classifyLlmError` gives the same kind for the same status. The library's own
  errors and the model span's `scope` read `vertex.chat`, `vertex.chatWithTools`
  and `vertex.chatWithToolLoop`.
- **Catalogue and routing.** The subpath registers nothing: `isProviderConfigured`,
  `resolveModel` and the other routing helpers do not know a `vertex` provider.

## Vertex AI's OpenAI-compatible endpoint

`@verevoir/llm/vertex-openai` calls the Chat Completions endpoint Google Cloud
Vertex AI offers for models of several publishers:
`POST https://aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/endpoints/openapi/chat/completions`.
It exports `chat`, `chatWithTools`, `chatWithToolLoop` and `PROVIDER`
(`'vertex-openai'`), the namespaced `vertexOpenAI`, and two error classes,
`VertexOpenAIConfigError` and `VertexOpenAITokenError`.

```bash
npm install @verevoir/llm openai google-auth-library
```

`openai` and `google-auth-library` are optional peers; this is the only subpath
that imports `google-auth-library`. `@verevoir/llm/vertex` does not need it
named: `@anthropic-ai/vertex-sdk` brings its own.

```ts
import { vertexOpenAI } from '@verevoir/llm/vertex-openai';

// GOOGLE_CLOUD_PROJECT is set in the environment.
const reply = await vertexOpenAI.chat({
  systemPrompt: 'You are a helpful assistant.',
  turns: [{ role: 'user', content: 'Hello' }],
  model: 'google/gemini-3.5-flash',
});
```

The three calls are the ones `@verevoir/llm/samba` and `/mistral` have, built by
the same code: the same messages, tool calls, tool loop and retries. What
differs:

- **The model is required.** There is no catalogue and no default: pass `model`
  in the endpoint's `<publisher>/<model>` form. It is sent exactly as given. A
  call with no `model` (or a blank one) is refused with a
  `VertexOpenAIConfigError` whose `setting` is `'model'`, before any token is
  asked for or any request sent. `modelClass` chooses nothing here; it is still
  reported as `TokenUsage.direction`.
- **Credentials.** Authentication is Google Cloud's standard credentials flow,
  through `google-auth-library`, for the scope
  `https://www.googleapis.com/auth/cloud-platform`. The access token is asked
  for before every request, a tool loop's included, so a token the library has
  replaced is the one sent; the library keeps the token it holds and fetches
  another only when that one is about to expire. No credential is looked up
  when the subpath is imported. There is no API key: a per-call `apiKey` is
  refused (`setting: 'apiKey'`), and `OPENAI_API_KEY`, `OPENAI_BASE_URL`,
  `OPENAI_ORG_ID` and `OPENAI_PROJECT_ID` are not used.
- **Project and location.** `ChatOptions` has no field for them. The project
  comes from `GOOGLE_CLOUD_PROJECT` and the location from
  `GOOGLE_CLOUD_LOCATION`, read on each call. These are not the variables
  `@verevoir/llm/vertex` reads, and neither subpath reads the other's. With no
  project the call is refused with a `VertexOpenAIConfigError`
  (`setting: 'GOOGLE_CLOUD_PROJECT'`, message
  `No Vertex AI project: set GOOGLE_CLOUD_PROJECT.`). The location defaults to
  `global`, which is served by `aiplatform.googleapis.com`; any other location
  is served by `{location}-aiplatform.googleapis.com`. Some models answer only
  at `global`. A project or location that is not a plain identifier is refused
  without being repeated, since both become part of the URL the token is sent
  to. There is no base-URL override.
- **Usage.** `provider` is `'vertex-openai'` and `route` is `'google-cloud'`.
  `inputTokens` is `prompt_tokens` less any cached tokens, and
  `cacheReadInputTokens` is `prompt_tokens_details.cached_tokens` when the
  endpoint reports it. When it reports none (the member is absent or `null`)
  the count is `0`, as on the other OpenAI-compatible adapters, and this
  adapter does not set `unreported`, so its absence here means "not
  examined". `cacheCreationInputTokens` is always `0`.
  Reasoning tokens are counted within `outputTokens`: where the response's
  `total_tokens` equals prompt + completion + reasoning, the endpoint reported
  them apart from `completion_tokens` and they are added; otherwise
  `completion_tokens` is taken as the whole output. `TokenUsage` has no
  separate reasoning count.
- **Cost.** The subpath adds no price. The price book looks a usage up by the
  exact model name sent, then by `vertex-openai/<that name>`; a name with no
  entry is `unpriced`.
- **Failures.** The `openai` SDK's errors are thrown as they are, so
  `classifyLlmError` reads the endpoint's status as on any other adapter. The
  SDK's own retries are off on this adapter (`maxRetries: 0` on its client), so
  the library's retry policy is the only one: a retryable status is sent again
  only by that policy, three times at most, and an access token is asked for
  before each of those requests. A failure to obtain an access token is a `VertexOpenAITokenError`: no request
  was sent, it carries no `status`, and it classifies as `other`, not
  retryable, so it does not read as the endpoint's refusal of the request or
  of the credential. Its message is fixed and holds no text from the
  credentials library; that library's own error is on `cause`.
  `VertexOpenAIConfigError` classifies as `other` too. The access token is in
  no error, span or log line this library writes.
- **Catalogue and routing.** The subpath registers nothing: `isProviderConfigured`,
  `resolveModel` and the other routing helpers do not know a `vertex-openai`
  provider.

## Cost accounting

Every call returns a `TokenUsage` shaped as
`{ provider, model, direction, inputTokens, outputTokens, ... }`. The cost API
is `createPriceBook(...)` / `book.costOf(usage)` — it prices from LiteLLM's
live price table, with a bundled snapshot as the fallback, and reports an
unmatched model as `unpriced` rather than `$0`. The package also exports
`sumUsages` and `formatTokensCompact` for rollups and compact displays. The
older per-adapter `rates` tables and `estimateCostUSD` are kept for
back-compat but `@deprecated` — use `createPriceBook` instead. The
**direction** field tracks the model-class semantic (`reasoning` /
`extraction`) so rollups can break down "spent X on reasoning + Y on extraction"
natively.

**Counts a provider did not report (`TokenUsage.unreported`).** On
`@verevoir/llm/anthropic` and `@verevoir/llm/vertex`, on every call shape and
whether the request is streamed or whole, a count the provider's reply left out
(missing or `null`) is 0 in its number field and named in
`unreported?: readonly UsageCountName[]`, where `UsageCountName` is
`'inputTokens' | 'outputTokens' | 'cacheCreationInputTokens' | 'cacheReadInputTokens'`.
A count reported as 0 is not listed. The list is in that declared order, and the
member is absent, not `[]`, when all four counts were reported. A summed usage
(a `chat` continued after a progress-only reply, `chatWithToolLoop`) lists every
count any call in the sum left out; each call's `onUsage` lists only its own.
On every other adapter the member is never set, and its absence means "not
examined". Pricing is unchanged: the number fields are what the price book reads.

**Prompt caching (`ChatOptions.cache`, Anthropic and Vertex only).** `TokenUsage` reports
cache reads (`cacheReadInputTokens`) and cache writes
(`cacheCreationInputTokens`) separately from plain input, and the price book
prices each at its own rate. A cache write costs more than plain input and only
pays back when a later call reads it, so the caller can choose per call:

```ts
await anthropic.chat({ systemPrompt, turns, cache: 'none' }); // write nothing
```

- `'default'` (or omitted): the adapter's standard breakpoints with the
  provider's five-minute lifetime.
- `'none'`: no `cache_control` anywhere in the request. For a one-off call
  whose prefix nothing will read again.
- `'prefix'`: the adapter's own breakpoint is the one on the system prompt (which
  caches the tools and the system prompt together), and it places none on the
  conversation; a caller's `Turn.cacheMark` is kept. For a call
  that shares its system prompt with sibling calls, but whose own conversation
  nothing else will read. With an empty `systemPrompt` there is no breakpoint on
  the system prompt, so the tools are not cached by one.

An empty `systemPrompt` (`''`) sends no prompt block under any value, and so no
breakpoint on it; any transport identity block is still sent, unmarked. A prompt
of white space is text and is sent as a block, marked except under `'none'`.

```ts
await anthropic.chatWithToolLoop({ systemPrompt, turns, tools, executor, cache: 'prefix' });
```

`'prefix'` is a trade, not a saving in every case. Within one tool loop,
`'default'` writes the growing conversation to the cache on each iteration so
the next iteration can read it back; under `'prefix'` each iteration re-sends
the whole conversation uncached. That costs more plain input tokens per
iteration and saves the cache-write premium on the conversation. It pays only
when the conversation is short, or when nothing will read it again; for a long
loop `'default'` is usually the cheaper choice. The provider's minimum
cacheable length still applies to the system prompt: a prefix shorter than it
is not cached at all, under any value.

It applies to `chat`, `chatWithTools` and every call `chatWithToolLoop` makes.
Every other adapter accepts the option and ignores it.

**Choosing the breakpoints yourself (`Turn.cacheMark`).** A caller that runs its
own conversation, one `chatWithTools` call a step, can say which turns end at a
breakpoint. A turn with `cacheMark: true` is sent with `cache_control` on its
last block (a string turn becomes one text block):

```ts
await anthropic.chatWithTools({
  systemPrompt,
  tools,
  turns: [
    { role: 'user', content: 'first question' },
    { role: 'assistant', content: 'first answer', cacheMark: true },
    { role: 'user', content: 'follow-up' },
  ],
});
```

- The lifetime is the one `cache` chooses for the request; a mark has none of its own.
- When any turn is marked, the adapter adds no conversation mark of its own
  (a tool loop's, or `chat`'s progress continuation's): the caller's marks stand alone.
- `cache: 'none'` places no marks, the caller's included. `cache: 'prefix'` stops
  only the adapter's own marks, so the caller's are kept.
- A request carries at most four breakpoints, and the system prompt's counts
  when one is sent: an empty prompt (`''`) sends no prompt block and is not
  counted, so four turns may be marked. A request with more is refused before
  anything is sent, with a plain error, with the request's own count in place of
  the 5:
  `Turn.cacheMark: this request would carry 5 cache breakpoints (system prompt and marked turns); the provider allows at most 4`.
  A marked turn with an empty block array places nothing and is not counted.
- It is honoured by `/anthropic` and `/vertex`, and ignored by `/claude-cli` and
  every other adapter, as `cache` is. A request with no marked turn is built without the member's involvement.

When the provider returns the cache-write split by lifetime,
`cacheCreationEphemeral5mInputTokens` / `cacheCreationEphemeral1hInputTokens`
carry it and `book.costOf(usage)` prices each part at its own rate.

**`costUsdReported` (claude-cli only).** `@verevoir/llm/claude-cli` relays the
CLI's own `total_cost_usd` as the optional `TokenUsage.costUsdReported`. It is
the CLI's own figure: **API-equivalent** on a subscription login, but **billed
money** on a metered Console login. The field does not know which (see the CHANGELOG
`SECURITY:` entry for 0.36.0). It is absent (never defaulted to `0` or `NaN`) unless the
CLI reports a finite number >= 0, and is then relayed as-is, except that a
`-0` becomes `0`; a reported `0` is relayed. A malformed value is recorded as
`TokenUsage.costUsdReportedInvalidType` (`negative`, `non-finite`, or the type
name such as `string` or `null`) and on the span as
`verevoir.llm.cost_usd_reported_invalid_type`, so it is not
mistaken for a missing one. Every other adapter leaves it absent — their cost
comes from the PriceBook.

## Model-span audit hook

`setModelSpanSink(sink)` registers an optional, process-wide sink that fires
once per underlying model call with a `ModelSpan`: the call's `TokenUsage`
plus the emitting `scope` (`<provider>.<entry>`, e.g.
`anthropic.chatWithToolLoop`, `samba.chat`). Every adapter emits it from every
entry point — `chat`, `chatWithTools`, and `chatWithToolLoop` alike — so a
consumer can audit every model call across providers from one registration,
independent of any per-call `onUsage` hook. Because emission is per underlying
model call, a single `chatWithToolLoop` call yields **one span per iteration**:
expect multiple spans from one loop, each carrying that iteration's own usage
(not the aggregate). Off by default (no sink, no behaviour change); a throwing
sink is caught and warned, never breaking the call. Pass `null` to detach.

## Telemetry

Every provider call is one OpenTelemetry CLIENT span named `chat {model}`,
`{model}` being the model id the call requested (`/claude-cli` names
`default` when the caller names none). On `/claude-cli` the call is one
`claude` turn, so a `chatWithToolLoop` there is one span; on every other
adapter a tool loop is one span per model call. The span follows the
OpenTelemetry Semantic Conventions for Generative AI in
[`open-telemetry/semantic-conventions-genai`](https://github.com/open-telemetry/semantic-conventions-genai/tree/v0.1.0),
tag `v0.1.0` (status: Development). Its attribute names are held in
`src/otel.ts`, not imported from `@opentelemetry/semantic-conventions`.

The standard attributes:

- `gen_ai.operation.name` — always `chat`.
- `gen_ai.provider.name` — the conventions' well-known value where one
  applies (see the table below). This is the span's alone: the `provider`
  on the returned `TokenUsage`, which pricing, routing and the model-span
  sink use, is the library's own adapter id (`vertex`, `google`,
  `claude-cli`, ...).
- `gen_ai.request.model` — the model id requested.
- `gen_ai.response.model` — the model id the provider answered with (not
  set by `/google`).
- `gen_ai.response.id` — the provider's id for the reply (not set by
  `/google` or `/claude-cli`).
- `gen_ai.usage.input_tokens` — every input token of the call, those read
  from and written to a cache included (see the table below).
- `gen_ai.usage.output_tokens` — the reply's tokens.
- `gen_ai.usage.cache_read.input_tokens` — input tokens read from the
  provider's cache.
- `gen_ai.usage.cache_write.input_tokens` — input tokens written to the
  provider's cache.
- `error.type` — on a failed call, the thrown error's `name`.

The registry at v0.1.0 says a well-known `gen_ai.provider.name` that applies
MUST be used, and otherwise a custom value MAY be. Each value is a
`GEN_AI_PROVIDER_*` constant in `src/otel.ts`:

| Adapter                     | `gen_ai.provider.name` | Why                                                                                                                                                                                   |
| --------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/anthropic`, `/claude-cli` | `anthropic`            | Anthropic's API answers the call                                                                                                                                                      |
| `/vertex`, `/vertex-openai` | `gcp.vertex_ai`        | The call is made to Vertex AI's endpoint (`aiplatform.googleapis.com`), whichever model family answers                                                                                |
| `/google`                   | `gcp.gemini`           | Its client's `vertexai` is false                                                                                                                                                      |
| `/google` on Vertex AI      | `gcp.vertex_ai`        | Its client's `vertexai` is true, as the SDK decides from its options and environment                                                                                                  |
| `/openai`                   | `openai`               | The registry's value                                                                                                                                                                  |
| `/deepseek`                 | `deepseek`             | The registry's value                                                                                                                                                                  |
| `/mistral`                  | `mistral`              | The registry's value at v0.1.0, which renamed it from `mistral_ai`; its CHANGELOG: "Rename the `gen_ai.provider.name` value `mistral_ai` to `mistral` to match Mistral's brand name." |
| `/samba`                    | `samba`                | No well-known value applies: the library's own, a custom value                                                                                                                        |

On `/vertex` with `ANTHROPIC_VERTEX_BASE_URL` set, the value is `gcp.vertex_ai`
all the same: it names the home of the wire format the request is in, Vertex
AI's, and not the address called.

The library's own, under `verevoir.llm.*` because v0.1.0 has no attribute
for them:

- `verevoir.llm.cache_creation.ephemeral_5m_input_tokens` — the part of a
  cache write kept for 5 minutes.
- `verevoir.llm.cache_creation.ephemeral_1h_input_tokens` — the part kept
  for 1 hour.
- `verevoir.llm.provider_request_id` — the provider's own id for the call
  (`/anthropic`, `/vertex`, `/claude-cli`).
- `verevoir.llm.session_id` — `/claude-cli` on a held session: the CLI's
  session id, shared by every turn on it.
- `verevoir.llm.cost_usd_reported` — the cost in USD the provider itself
  reported (`/claude-cli`), never one this library computed.
- `verevoir.llm.cost_usd_reported_invalid_type` — the kind of a malformed
  reported cost (`negative`, `non-finite` or a type name).

An attribute the provider gave no value for is left unset, on every adapter:
a usage count the reply didn't carry is not on the span, and
`gen_ai.usage.input_tokens` is never made from the cache counts alone. A `0`
the provider sent is a `0`. (`chat()`'s returned `TokenUsage` is not the
span: it has a number for every count, `0` where the provider gave none.)
What `gen_ai.usage.input_tokens` holds, adapter by adapter — the returned
`TokenUsage` and its cost are the provider's own counts on every adapter:

| Adapter                                | Provider's input count includes cached tokens? | `gen_ai.usage.input_tokens`               |
| -------------------------------------- | ---------------------------------------------- | ----------------------------------------- |
| `/anthropic`, `/vertex`, `/claude-cli` | No                                             | `input_tokens` + cache read + cache write |
| `/deepseek`                            | Yes                                            | `prompt_tokens` as given                  |
| `/openai`                              | Yes                                            | `input_tokens` as given                   |
| `/google`                              | Yes                                            | `promptTokenCount` as given               |
| `/samba`, `/mistral`, `/vertex-openai` | Yes                                            | `prompt_tokens` as given                  |

The library depends on `@opentelemetry/api` alone. With no OpenTelemetry SDK
installed by the application, the API's own no-op tracer answers, so the
spans cost nothing and change no behaviour.

A span never carries a prompt, a reply or an error's message. On a failed
call it records the error's `name` (and an HTTP status, where the error has
one) — never the message or the stack — and the caller gets the original
error unchanged.

## Advisor pair

`withAdvisor(tools, executor, advisor)` (core export, SDK-free) turns any tool
loop into a **pair**: a cheap executor model does the work, and a
`consult_advisor` tool puts a stronger model one call away when it hits a
decision it cannot confidently resolve. The advisor **guides — it never
certifies**: its answer comes back as an ordinary tool result and the executor
carries on. The advisor is dependency-injected as a `chat` function, so any
adapter (or your own function) can answer:

```ts
import { withAdvisor } from '@verevoir/llm';
import { anthropic } from '@verevoir/llm/anthropic';
import { chatWithToolLoop } from '@verevoir/llm/samba';

const { tools, executor } = withAdvisor(myTools, myExecutor, {
  chat: anthropic.chat, // the advisor model — any adapter's chat
  systemPrompt: 'You are the senior reviewer. Hold answers to the practices.',
  onConsult: ({ question, usage }) => recordConsult(question, usage), // optional metrics
});

const result = await chatWithToolLoop({
  systemPrompt: 'Do the task. Consult your advisor when unsure.',
  turns: [{ role: 'user', content: task }],
  tools,
  executor, // consults route to anthropic; every other tool runs as before
  modelClass: 'extraction', // the cheap executor tier
});
```

### Content blocks: images and PDF documents

`ToolExecutor` may return `Promise<string | ContentBlock[]>`, not only a plain
string. Returning `ContentBlock[]` lets a tool hand back an `image` or
`document` block (e.g. a screenshot, a generated PDF) instead of text.
`@verevoir/llm/anthropic` (and `@verevoir/llm/vertex`, which shares its
implementation) passes both through to the model unchanged, in
`tool_result.content` and in user-turn content alike. Every other adapter can
only carry text: a non-text block reaching one of them throws the named
`UnsupportedContentBlockError` (`provider` + `blockType`) instead of being
silently dropped or stringified.

```ts
import { chatWithToolLoop, type ContentBlock } from '@verevoir/llm/anthropic';

const screenshotTool = {
  name: 'screenshot',
  description: 'Capture the current screen as an image.',
  input_schema: { type: 'object', properties: {} },
};

const result = await chatWithToolLoop({
  systemPrompt: 'Diagnose the UI bug from the screenshot.',
  turns: [{ role: 'user', content: 'What is wrong with this page?' }],
  apiKey: process.env.ANTHROPIC_API_KEY,
  tools: [screenshotTool],
  executor: async (toolUse): Promise<ContentBlock[]> => {
    const png = await captureScreenshot(); // base64 PNG data
    return [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }];
  },
});
```

The input `tools` array is never mutated; a name collision with the consult
tool throws at wrap time (`toolName` renames it). A failing advisor never kills
the work — the executor gets a legible "advisor unavailable" result and
carries on. The advisor's own adapter emits its model span as usual, so
`setModelSpanSink` sees both sides of the pair.

## See also

- [`llms.txt`](./llms.txt) — LLM-agent-facing description of this package.
- [`CHANGELOG.md`](./CHANGELOG.md) — release history.
- [`examples/`](./examples/) — runnable usage examples per subpath (land with
  the extraction slice).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
