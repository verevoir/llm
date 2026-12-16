/**
 * A fake of `node:child_process` for the `/claude-cli` tests that mock it:
 *
 *   vi.mock('node:child_process', () => import('../test-support/claude-child.js'));
 *
 * `spawn` is a `vi.fn` each test scripts, usually to return a `fakeClaudeChild`.
 * `readSystemPromptAtSpawn` reads the system prompt file a spawn was given, and
 * `queueRunningChild` queues a child that does so and stays running.
 * `useScratchTmpdir` keeps what a test leaves in the temporary directory out of
 * the real one.
 * Vitest gives each test file its own copy of this module.
 *
 * The build leaves this directory out (`tsconfig.build.json`), so nothing here
 * is published.
 */

import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';

export const spawn = vi.fn();

/** Give each test its own `TMPDIR`, deleted afterwards. A fake child that
 * never closes leaves its system prompt file behind. */
export function useScratchTmpdir() {
  let scratch: string;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'claude-cli-test-'));
    vi.stubEnv('TMPDIR', scratch);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(scratch, { recursive: true, force: true });
  });
}

export type FakeClaudeChild = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: {
    write: (s: string) => void;
    end: () => void;
    on: (event: string, listener: (...args: unknown[]) => void) => void;
  };
  kill: ReturnType<typeof vi.fn>;
  /** Unset, as on a child that never started, until a test assigns it. */
  pid?: number;
};

/**
 * A fake `claude` child: the child, its stdout and its stderr are
 * EventEmitters, as the adapter reads them; `stdin.write` records each write
 * in `written`; `stdin.end` and `stdin.on` do nothing; `kill` is a spy. The
 * test emits the output and the `close` itself, or through `emitLine` (one
 * stream-json line) and `emitRaw` (stdout text as given). `wrote(n)`
 * resolves once `n` writes have been made, at once if they already have, so a
 * test awaits the write rather than polling `written`.
 */
export function fakeClaudeChild() {
  const written: string[] = [];
  let waiters: { n: number; resolve: () => void }[] = [];
  const wrote = (n: number): Promise<void> => {
    if (written.length >= n) return Promise.resolve();
    return new Promise<void>((resolve) => {
      waiters.push({ n, resolve });
    });
  };
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: {
      write: (s: string) => {
        written.push(s);
        for (const waiter of waiters) if (waiter.n <= written.length) waiter.resolve();
        waiters = waiters.filter((waiter) => waiter.n > written.length);
      },
      end: () => {},
      on: () => {},
    },
    kill: vi.fn(),
  }) as FakeClaudeChild;
  return {
    child,
    written,
    wrote,
    emitLine: (obj: unknown) => child.stdout.emit('data', Buffer.from(JSON.stringify(obj) + '\n')),
    emitRaw: (text: string) => child.stdout.emit('data', Buffer.from(text)),
  };
}

/** What a command would have found at its `--system-prompt-file` path. */
export interface SystemPromptAtSpawn {
  path: string;
  dir: string;
  text: string;
  dirMode: number;
  fileMode: number;
}

/** Read the file named by `--system-prompt-file` in a spawn's `args`.
 * Synchronous, so it sees the file as it is when `spawn` is called. */
export function readSystemPromptAtSpawn(args: readonly string[]): SystemPromptAtSpawn {
  const flag = args.indexOf('--system-prompt-file');
  if (flag < 0) throw new Error('test setup: spawn was given no --system-prompt-file');
  const path = args[flag + 1];
  const dir = dirname(path);
  return {
    path,
    dir,
    text: readFileSync(path, 'utf8'),
    dirMode: statSync(dir).mode & 0o777,
    fileMode: statSync(path).mode & 0o777,
  };
}

/** Queue one spawn: a child that stays running until the test ends it.
 * `spawned` resolves, when `spawn` is called, with what the system prompt file
 * held then. Await it before acting on the child: the adapter writes the file
 * first, so `spawn` is not called synchronously with the adapter's call. */
export function queueRunningChild() {
  const fake = fakeClaudeChild();
  const spawned = new Promise<SystemPromptAtSpawn>((resolve, reject) => {
    spawn.mockImplementationOnce((_command: string, args: string[]) => {
      try {
        resolve(readSystemPromptAtSpawn(args));
      } catch (err) {
        reject(err);
      }
      return fake.child;
    });
  });
  return { ...fake, spawned };
}

/** Queue one spawn: a child that writes `stdout` and then closes with code 0. */
export function queueClaudeOutput(stdout: string) {
  spawn.mockImplementationOnce(() => {
    const { child } = fakeClaudeChild();
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from(stdout));
      child.emit('close', 0, null);
    });
    return child;
  });
}
