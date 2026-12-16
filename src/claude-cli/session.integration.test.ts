import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The real command, with its stdout also copied here: the library reads the
// `init` event itself and does not hand it back, and the live cases are about
// what that event lists. Adding a listener leaves the library's own untouched.
const stdoutOfSessions: string[] = [];
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: ((command: string, args: readonly string[], options: object) => {
      const child = (
        actual.spawn as (...a: unknown[]) => import('node:child_process').ChildProcess
      )(command, args, options);
      if (args.includes('--input-format')) {
        child.stdout?.on('data', (chunk: Buffer) => stdoutOfSessions.push(chunk.toString()));
      }
      return child;
    }) as typeof actual.spawn,
  };
});

import { chatWithToolLoop } from './index.js';
import type { ToolDef, ToolUse } from '../index.js';

/**
 * Real-binary integration test for a held session WITH TOOLS — the evidence,
 * beside the 2.1.339 trial of 16 Dec 2026, for the flags `buildSessionArgs`
 * (session.ts) spawns it with. What a flag of the command does has changed
 * between its versions, so this is what to run, with the installed command,
 * before trusting a new version with those flags. Case 1b (two tools) is, with
 * the second trial of 16 Dec 2026, the evidence for `--allowedTools` naming
 * several tools.
 *
 * OPT-IN, like chat.integration.test.ts and for the same reasons: it spends
 * real usage, so it needs `RUN_CLAUDE_CLI_INTEGRATION_TEST=1`, and it is
 * skipped, not failed, where `claude --version` does not run. NOT part of the
 * default suite and NOT run in CI. Run it with
 * `RUN_CLAUDE_CLI_INTEGRATION_TEST=1 npm test -- session.integration`, with
 * `CLAUDE_CODE_OAUTH_TOKEN` set (case 2, which changes `CLAUDE_CONFIG_DIR`,
 * loses the interactive login).
 */

const OPTED_IN = process.env.RUN_CLAUDE_CLI_INTEGRATION_TEST === '1';

/** The same 10 s bound chat.integration.test.ts puts on `claude --version`;
 * it makes no model call. */
const VERSION_CHECK_TIMEOUT_MS = 10_000;

/** How long one live case's turn may take: one turn with one or two tool calls on the
 * real command, plus headroom. Source: judgement, NOT measured. Too low: a
 * live case fails on a slow turn. Too high: a hung command holds the opt-in
 * run for that long. To re-derive: time case 1 on the installed command and
 * allow generous headroom over it. */
const LIVE_TURN_TIMEOUT_MS = 120_000;

function claudeBinaryIsRunnable(): boolean {
  if (!OPTED_IN) return false;
  const result = spawnSync('claude', ['--version'], {
    encoding: 'utf8',
    timeout: VERSION_CHECK_TIMEOUT_MS,
  });
  return result.error === undefined && result.status === 0;
}

const CLAUDE_RUNNABLE = claudeBinaryIsRunnable();

const ECHO_TOOL: ToolDef = {
  name: 'echo',
  description: 'Returns the text it is given. Call it once with the text "ping".',
  input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
};

const SHOUT_TOOL: ToolDef = {
  name: 'shout',
  description: 'Returns the text it is given. Call it once with the text "pong".',
  input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
};

interface InitEvent {
  tools?: unknown;
  mcp_servers?: { name?: string }[];
  cwd?: string;
}

/** The `system`/`init` events in what the sessions' commands wrote. */
function initEvents(): InitEvent[] {
  const events: InitEvent[] = [];
  for (const line of stdoutOfSessions.join('').split('\n')) {
    try {
      const evt = JSON.parse(line) as { type?: string; subtype?: string };
      if (evt.type === 'system' && evt.subtype === 'init') events.push(evt as InitEvent);
    } catch {
      // Not a JSON line.
    }
  }
  return events;
}

/** One turn on a throwaway session with the given tools (the echo tool by
 * default), asked to call them. A rejection is returned, not thrown: some cases
 * look only at the `init`. */
async function runOneTurn(
  { tools, request }: { tools: ToolDef[]; request: string } = {
    tools: [ECHO_TOOL],
    request: 'Call the echo tool with the text "ping", then say done.',
  }
) {
  stdoutOfSessions.length = 0;
  const toolUses: ToolUse[] = [];
  const outcome = await chatWithToolLoop({
    systemPrompt: 'You are a test fixture. Use the tools when asked, then say done.',
    turns: [{ role: 'user', content: request }],
    tools,
    executor: async (use) => {
      toolUses.push(use);
      return String((use.input as { text?: unknown }).text ?? '');
    },
  }).then(
    () => undefined,
    (err: unknown) => err
  );
  return { inits: initEvents(), toolUses, outcome };
}

/** A settings file whose SessionStart hook writes `marker` and that denies the
 * bridge's tool — what a user's own settings may hold, and what must not take
 * effect: if the deny rule loaded, the model's call would not reach the
 * executor. Plugins are not planted: a real one needs a real marketplace, so
 * plugin exclusion is not checked here. */
function writeHookSettings(settingsPath: string, marker: string): void {
  writeFileSync(
    settingsPath,
    JSON.stringify({
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: `touch ${JSON.stringify(marker)}` }] },
        ],
      },
      permissions: { deny: ['mcp__llm-tools__echo'] },
    })
  );
}

describe.skipIf(!OPTED_IN)(
  'claudeCli held session with tools — real claude binary (opt-in, spends real usage when it runs)',
  () => {
    describe.skipIf(!CLAUDE_RUNNABLE)('case 1: the bridge and nothing else', () => {
      let run: Awaited<ReturnType<typeof runOneTurn>>;
      beforeAll(async () => {
        run = await runOneTurn();
      }, LIVE_TURN_TIMEOUT_MS);

      it('a session with tools lists exactly the bridge tool and only the bridge server', () => {
        expect(
          run.inits.map((init) => ({
            tools: init.tools,
            servers: (init.mcp_servers ?? []).map((s) => s.name),
          }))
        ).toEqual([{ tools: ['mcp__llm-tools__echo'], servers: ['llm-tools'] }]);
      });

      it('the turn resolves', () => {
        expect(run.outcome).toBeUndefined();
      });

      it('the model calls the bridge tool', () => {
        expect(run.toolUses.map((use) => use.name)).toEqual(['echo']);
      });
    });

    describe.skipIf(!CLAUDE_RUNNABLE)('case 1b: the bridge with two tools', () => {
      let run: Awaited<ReturnType<typeof runOneTurn>>;
      beforeAll(async () => {
        run = await runOneTurn({
          tools: [ECHO_TOOL, SHOUT_TOOL],
          request:
            'Call the echo tool with the text "ping", then the shout tool with the text "pong", then say done.',
        });
      }, LIVE_TURN_TIMEOUT_MS);

      it('a session with two tools lists exactly the two bridge tools in its one init', () => {
        expect(
          run.inits.map((init) => (Array.isArray(init.tools) ? [...init.tools].sort() : init.tools))
        ).toEqual([['mcp__llm-tools__echo', 'mcp__llm-tools__shout']]);
      });

      it('the model calls each of the two tools', () => {
        expect([...new Set(run.toolUses.map((use) => use.name))].sort()).toEqual(['echo', 'shout']);
      });
    });

    describe.skipIf(!CLAUDE_RUNNABLE)('case 2: user settings in CLAUDE_CONFIG_DIR', () => {
      let configDir: string;
      let marker: string;
      let run: Awaited<ReturnType<typeof runOneTurn>>;
      beforeAll(async () => {
        configDir = mkdtempSync(join(tmpdir(), 'claude-cli-live-config-'));
        marker = join(configDir, 'session-start-ran');
        writeHookSettings(join(configDir, 'settings.json'), marker);
        vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
        run = await runOneTurn();
      }, LIVE_TURN_TIMEOUT_MS);
      afterAll(() => {
        vi.unstubAllEnvs();
        rmSync(configDir, { recursive: true, force: true });
      });

      it('no SessionStart hook of the user settings runs', () => {
        expect(existsSync(marker)).toBe(false);
      });

      it('the command started and sent one init listing exactly the bridge tool', () => {
        expect(run.inits.map((init) => init.tools)).toEqual([['mcp__llm-tools__echo']]);
      });

      it('a user deny rule for the bridge tool does not stop the model calling it', () => {
        expect(run.toolUses.map((use) => use.name)).toEqual(['echo']);
      });
    });

    describe.skipIf(!CLAUDE_RUNNABLE)(
      "case 3: project settings in the working directory's parent",
      () => {
        let scratch: string;
        let marker: string;
        let run: Awaited<ReturnType<typeof runOneTurn>>;
        beforeAll(async () => {
          scratch = mkdtempSync(join(tmpdir(), 'claude-cli-live-parent-'));
          mkdirSync(join(scratch, '.claude'));
          marker = join(scratch, 'session-start-ran');
          writeHookSettings(join(scratch, '.claude', 'settings.json'), marker);
          vi.stubEnv('TMPDIR', scratch);
          run = await runOneTurn();
        }, LIVE_TURN_TIMEOUT_MS);
        afterAll(() => {
          vi.unstubAllEnvs();
          rmSync(scratch, { recursive: true, force: true });
        });

        it('the command started and sent one init listing exactly the bridge tool', () => {
          expect(run.inits.map((init) => init.tools)).toEqual([['mcp__llm-tools__echo']]);
        });

        it("the session's working directory is under the planted TMPDIR", () => {
          expect(run.inits.map((init) => init.cwd?.startsWith(realpathSync(scratch)))).toEqual([
            true,
          ]);
        });

        it('no SessionStart hook of the parent directory settings runs', () => {
          expect(existsSync(marker)).toBe(false);
        });
      }
    );
  }
);
