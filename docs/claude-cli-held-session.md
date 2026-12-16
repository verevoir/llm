# `@verevoir/llm/claude-cli`: flags, evidence and corrections

This is the one place that tells what each flag of the `claude` command is
there for, what it was seen to do, on which version, by which trial or live
case, and what is not confirmed. The code's comments, the README and the
CHANGELOG say what the code does and point here. Where the sources once
disagreed, the code and its tests decide: `buildSessionArgs` in
`src/claude-cli/session.ts` and `buildArgs` in `src/claude-cli/index.ts`.

Contents: [Purpose](#purpose) · [Single-call flags](#single-call-flags) ·
[Held-session flags](#held-session-flags) · [The check](#the-check) ·
[The tool gate](#the-tool-gate) · [Evidence](#evidence) ·
[Not confirmed](#not-confirmed) · [Corrections](#corrections)

## Purpose

- **A single call (`chat()` without a session)** gives the model no tool at
  all.
- **A held session with tools** gives the model exactly the caller's tools and
  nothing else: no built-in tool, no tool of another MCP server, the bridge's
  tools (through the embedded bridge, `src/claude-cli/mcp-bridge.ts`)
  reachable. The operator's framing: "it is unlikely there will ever be no
  tools for a conversation".
- **A held session with no tools** uses the single-call flags below, runs in
  `tmpdir()` and is never checked, having no declared tools to compare.

What a flag of the command does has changed between its versions, so in both
cases the flags are the means and the check of the `init` event is what is
trusted ([The check](#the-check)).

## Single-call flags

| Flag                                      | What it is for                                                                                                                                                                   | What it was observed to do                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Version                                                                                 | Evidence                                                         | When                                                   |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------ |
| `--disallowedTools "*"`                   | No tool at all                                                                                                                                                                   | Removes a tool named bare from context entirely ("absent", not "refused"); a scoped rule such as `Bash(rm *)` leaves the tool advertised and denies only matching calls. `EndConversation` is documented as exempt from deny rules while any other tool remains, so expect it to survive. Three `init` events reported `"tools":[]`; asked to run `pwd` through Bash, the model said it had no tool and declined to invent one; no `tool_use` block anywhere in the transcript | Confirmed on the 0.26.3 correction's version; the third probe's version is not recorded | The 0.26.3 direct check; the third probe ([Evidence](#evidence)) | 0.26.3 (14 Sep 2026); the probe's date is not recorded |
| `--tools ""` (no longer passed)           | Was meant to disable tool use                                                                                                                                                    | Read as "not set": a silent no-op, so every call fell through to the command's default built-in tool set. The command's `--tools` takes a space-separated allowlist of tool names, so `""` reads as not set. This shipped in this package's versions 0.25.0 to 0.26.2. The package's "no-bypass" architecture rests on this property: a model reads files only through the caller's tools                                                                                      | Not recorded (the 0.26.3 correction's version)                                          | The operator ran the command and relayed the answer              | 0.26.3 (14 Sep 2026)                                   |
| `--allowedTools` (not passed by `chat()`) | Considered and rejected                                                                                                                                                          | Additive on top of the command's own default safe-list ("these run without prompting"); it removes nothing, so using it as an allowlist would have been a second silent fail-open                                                                                                                                                                                                                                                                                              | Not recorded                                                                            | Confirmed (0.26.3)                                               | 0.26.3 (14 Sep 2026)                                   |
| `--bare` (not passed)                     | Considered and rejected                                                                                                                                                          | Its own `--help` says that under it Anthropic auth is strictly `ANTHROPIC_API_KEY` or `apiKeyHelper`, and OAuth and the keychain are never read, so it would fail with no key or spend the purchased one. `--safe-mode` gives the same determinism and leaves auth working                                                                                                                                                                                                     | Not recorded                                                                            | The command's `--help`, relayed                                  | Not recorded                                           |
| `--json-schema` (not passed)              | Considered and rejected                                                                                                                                                          | The Messages-API path has no equivalent, so the two substrates would silently run different contracts                                                                                                                                                                                                                                                                                                                                                                          | Not applicable                                                                          | None                                                             | Not applicable                                         |
| `--verbose`                               | Required by `--output-format stream-json`                                                                                                                                        | `-p --output-format stream-json` without it fails at once, before any stream-json line, with "Error: When using --print, --output-format=stream-json requires --verbose", exit 1                                                                                                                                                                                                                                                                                               | Not recorded                                                                            | A real invocation                                                | Not recorded                                           |
| `--strict-mcp-config`                     | No MCP server from any configuration source                                                                                                                                      | Passed on every invocation; `chat()` never passes `--mcp-config`, so the effective set is empty. Defence in depth alongside `--safe-mode`, not a claim that `--safe-mode` alone was shown insufficient                                                                                                                                                                                                                                                                         | Not applicable                                                                          | Not observed on its own                                          | Not applicable                                         |
| `--safe-mode`                             | The command's own documented disabling of CLAUDE.md, skills, plugins, hooks, MCP servers and custom commands                                                                     | Not independently reconfirmed by this repository; whether it suppresses MCP-server loading is a separate open question for `chat()`                                                                                                                                                                                                                                                                                                                                            | Not recorded                                                                            | None                                                             | Not applicable                                         |
| `--no-session-persistence`                | Keep no session history                                                                                                                                                          | Effect not observed                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Not recorded                                                                            | None                                                             | Not applicable                                         |
| Working directory `tmpdir()`              | A project's `CLAUDE.md` and `.mcp.json` live relative to the working directory, and a review process's own is typically the repository under review, which the call must not see | Not observed on its own; defence in depth alongside `--safe-mode`                                                                                                                                                                                                                                                                                                                                                                                                              | Not applicable                                                                          | None                                                             | Not applicable                                         |

The model-pinning flag `--model` rests on the command's own `--help`
(class aliases or full ids) and has not been re-verified here against a live
invocation; it is stated as relayed, not confirmed.

## Held-session flags

A session with tools is spawned with the flags below. The 2.1.339 trial read
only the `tools` and `mcp_servers` of the `init` event.

| Flag                                                             | What it is for                                                                                                                                                                                                          | What it was observed to do                                                                                       | Version                                                                                            | Evidence                                                                                       | When           |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------- |
| `--tools ""`                                                     | No built-in tool                                                                                                                                                                                                        | An `init` event with no built-in tool                                                                            | 2.1.339 (read as "not set" on the 0.26.3 correction's version; the versions between are not known) | The 2.1.339 trial                                                                              | 16 Dec 2026    |
| `--allowedTools <each name>`                                     | The bridge's tools need no permission prompt. The names are separate arguments ending at `--setting-sources`                                                                                                            | The command admitted two names given this way: the `init` event listed exactly the two and the model called each | 2.1.339                                                                                            | The second trial, and the live test's two-tool case (case 1b in `session.integration.test.ts`) | 16 Dec 2026    |
| `--setting-sources project`                                      | Meant to leave out user and local settings: no user hooks, permissions or enabled plugins. `project` rather than an empty list, which is unproven on 2.1.339; the working directory holds nothing for `project` to load | Unconfirmed beyond what the live test reads                                                                      | Not confirmed                                                                                      | The opt-in live test                                                                           | Not recorded   |
| `--strict-mcp-config` and `--mcp-config`                         | The bridge is the only MCP server                                                                                                                                                                                       | Not separately observed                                                                                          | Not applicable                                                                                     | None                                                                                           | Not applicable |
| `--no-session-persistence`                                       | Asks the command to keep no session history                                                                                                                                                                             | Effect not observed                                                                                              | Not applicable                                                                                     | None                                                                                           | Not applicable |
| no `--safe-mode`                                                 | `--safe-mode` switches MCP servers off, so the bridge would be off                                                                                                                                                      | Without it the bridge connected                                                                                  | 2.1.339                                                                                            | The 2.1.339 trial                                                                              | 16 Dec 2026    |
| Working directory: the system prompt file's own `0700` directory | Holds nothing else for `project` settings to load                                                                                                                                                                       | Not observed on its own                                                                                          | Not applicable                                                                                     | None                                                                                           | Not applicable |

`--disallowedTools "*"` is not passed with tools: on 2.1.339 it removes an MCP
server's tools.

## The check

The flags are the means; the check is what is trusted, because what a flag
does has changed between versions more than once (`--tools ""` on the 0.26.3
version; `--disallowedTools "*"` and `--safe-mode` on 2.1.339).

- **A single call** requires the `init` event's `tools` array to be empty. A
  non-empty array, or no `init` found in the stream at all, throws rather than
  return a reply that may have used capabilities the call never declared.
- **A held session with tools** (`handleStreamLine`) compares the names in
  every `init` event's `tools`, as a set, with the expected
  `mcp__llm-tools__<tool>` names. The first turn must be preceded by one. Only
  names are read from the event, and only names reach the error.
- Failure is `CLAUDE_CLI_SESSION_TOOLS_MISMATCH` with a `reason`:
  `tools-mismatch` (an `init` listed other tools), `init-unreadable` (`tools`
  could not be read as a list of strings), `failed-before-init` (a `result`
  with `is_error: true` before any `init`, such as a start-up or login
  failure; its own remedy) and `no-init` (an `assistant` or `result` event, or
  a tool call, before any `init`).
- It **fails closed**: the process is ended and the session dropped. There is
  no retry and no fallback to other flags, because which flags to try is a
  change to this library, made by a person who has read what the command
  does.
- A later turn with no fresh `init` is not refused: the tool set is fixed at
  spawn.
- A process that exits before sending any event keeps its own error, naming
  the exit code or signal, which is more useful to the caller than a `reason`.
- If the stream-json shape changes, the check still fails closed: an
  unreadable `tools` is `init-unreadable`; an `init` never recognised leaves
  the first `assistant` or `result` to be refused as `no-init`; and if those
  are not recognised either, the turn's watchdog ends it. No turn runs before
  a matching `init` has been seen.

## The tool gate

A tool call runs only while `HeldSession.initChecked` is set (`gateOnInitCheck`
in `session.ts`). A call before the first check is refused, not held: the
command sends `init` before anything else, so a call ahead of it is a session
that is not what it should be. The turn fails as `no-init` (the same remedy as
an early `assistant` or `result`, so the error does not say which tripped it),
the process is ended, and the bridge answers `isError` with a fixed text that
names no tool, version or other detail of the session.

Threats considered:

- a call racing ahead of `init`;
- repeated early calls, which refuse the session once (`failToolCheck` sets
  `refusal` and disarms the bridge synchronously, so a later call is answered
  by the disarmed bridge);
- a later `init` that does not match, and a refusal for any other reason
  (`init-unreadable`, `no-init`, `failed-before-init`): each clears
  `initChecked` in `failToolCheck`, so the call is refused like a call before
  `init`, and `failToolCheck` is not called again because `refusal` is set.

`initChecked` opens when an `init` lists exactly the expected tools. It is
cleared first, for every reason, by `failToolCheck`. It does not open again
after a refusal: `closed` is set at the same time and `handleStreamLine`
skips the check once it is set. Its readers are the gate and
`handleStreamLine`'s early `assistant`/`result` check (`no-init`,
`failed-before-init`); after a refusal the gate finds it clear and refuses,
the early check is skipped because `closed` is set, and no `init` can set it
again. It is always `false` for a session with no tools.

There are two layers. Every close, refused or not, disarms the bridge at once,
so no new call reaches the gate afterwards; only an executor already started
completes (`mcp-bridge.test.ts`: a call in flight across `close()`). And the
gate refuses on its own, so a call that reaches it before the close has taken
effect still does not run.

## Evidence

**The 2.1.339 trial, 16 Dec 2026.** Read only the `tools` and `mcp_servers`
lists of the `init` event, on `claude` 2.1.339, under flag sets that included
the library's flags, those flags without `--safe-mode`, and the set
`buildSessionArgs` spawns. It saw `--tools ""` give
an `init` event with no built-in tool; `--disallowedTools "*"` remove an MCP
server's tools; and `--safe-mode` switch MCP servers off, the bridge
connecting without it.

**The second trial, 16 Dec 2026**, outside this repository: one turn through
the library as built at that base, on `claude` 2.1.339, with a session
declaring two tools. The `init` event listed exactly the two, and the model
called each. It is the evidence that `--allowedTools` admits several names
given as separate arguments.

**The three operator probes** (version not known):

- The second probe, the first to run to completion though it failed on expired
  OAuth: one process served multiple turns (two `result` lines on one stream,
  one `session_id`, `result_index` 0 then 1, one exit code for the whole run,
  no process exit between the turns); the terminal `result` matched
  `ClaudeCliStreamResultEnvelope` field-for-field (`type`, `result`,
  `is_error`, `subtype`, `stop_reason`, `usage` and `modelUsage` were all
  present, alongside several unmodelled fields that the code ignores);
  `"subtype":"success"` sat alongside `"is_error":true`, because `subtype`
  describes how the request/response cycle ended, not whether the content is
  an error, so only `is_error` is read; and the failure arrived in-band on
  stdout's `result` with stderr empty, so stderr or the exit code alone is
  never trusted. No model call reached a tool decision.
- The third probe, authenticated and run to completion with
  `--disallowedTools "*"`, with a turn that asked the model to invoke Bash
  and show the raw output: three turns, one process, one `session_id`,
  `result_index` 0, 1 and 2; all three `init` events reported `"tools":[]`;
  asked to run `pwd` through Bash, the model said it had no tool and declined
  to invent one; no `tool_use` block appeared anywhere in the transcript, so
  the model never attempted a call. It also observed `"mcp_servers":[]` on
  all three `init` lines, and its own MCP server never wrote its startup line,
  so the process was never spawned. The probes' version is not known.

The `init` event's `tools` and `mcp_servers` rest on the 2.1.339 trial and the
opt-in live test, not on these probes.

**The opt-in live test**, `src/claude-cli/session.integration.test.ts`, run
with `RUN_CLAUDE_CLI_INTEGRATION_TEST=1` and not part of the default suite. It
plants a user hook and a user `deny` permission (not a plugin), and some
project settings in the parent directory. Its case 1b is the two-tool case.

## Not confirmed

- **User and local settings**, with their hooks, permissions and plugins, are
  meant to be excluded by `--setting-sources project`. The trial did not read
  them; the live test checks a user hook and a user `deny` permission, not
  plugins, and has to be run to confirm.
- **Project settings** are looked for in the session's own empty `0700`
  directory. The live test's plant in the parent directory cannot show that
  the command ever looks there.
- **Managed policy settings**, which can carry hooks, are the one exception:
  the command is not known to offer a flag that skips them, and skipping an
  administrator's enforced policy would defeat it, so they are left to apply.
- **User memory** (`~/.claude/CLAUDE.md`), CLAUDE.md files in parent
  directories, user skills and custom commands may load. They add text, not
  tools, and a tool any of them brought would fail the check.
- **An MCP server that declares no tools** is excluded by
  `--strict-mcp-config` and not checked at run time.
- **`--no-session-persistence`**: its effect is not observed.
- **`--safe-mode` on `chat()`**: whether it suppresses MCP-server loading is
  open.
- **Versions** between the 0.26.3 correction's and 2.1.339 are not known.
- **`TOOL_CHECK_VERSION_WAIT_MS`** (10 s) comes from the bound
  `chat.integration.test.ts`'s preflight puts on `claude --version`, chosen
  there for a test, not re-measured for this use; 2.1.339 was the installed
  command at the time of writing.

## Corrections

**0.26.3 (14 Sep 2026).** Every published version from 0.25.0 through 0.26.2
passed `--tools ""`, and the file header claimed it disabled tool use
substrate-wide. It did not: the command read an empty string as not set, so
every call fell through to the command's default built-in tool set. Found by
confirming directly against the command (the operator ran it and relayed the
answer). There is no evidence of exploitation. The fix was
`--disallowedTools "*"`, and `chat()` now speaks stream-json on both stdin and
stdout so that it can read the `init` event's `tools` and refuse on a
mismatch, the mechanism that would have caught the defect on the first day.
MCP-server loading under `--safe-mode` was deliberately left out of that
change as a separate open question: `chat()` never passes `--mcp-config`, and
bundling the question in is what nearly let the `--tools ""` defect escape a
second time.

**0.55.0 (16 Dec 2026).** On `claude` 2.1.339 a held session with tools had no
tool at all, and nothing said so: `--disallowedTools "*"` removes an MCP
server's tools and `--safe-mode` switches MCP servers off. The notes in
`session.ts` had said an upstream fix would break `--disallowedTools "*"`.
This release gives a session with tools its own flags and adds the check of
every `init` event and the tool gate above.
