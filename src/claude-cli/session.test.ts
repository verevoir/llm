import { getEventListeners } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => import('../test-support/claude-child.js'));

// The real file system and the real bridge, with the functions a test needs to
// fail made replaceable.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm), writeFile: vi.fn(actual.writeFile) };
});
vi.mock('./mcp-bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mcp-bridge.js')>();
  return { ...actual, createToolBridge: vi.fn(actual.createToolBridge) };
});

import {
  spawn as mockSpawn,
  fakeClaudeChild as fakeChild,
  queueClaudeOutput,
  queueRunningChild,
  useScratchTmpdir,
  type FakeClaudeChild,
} from '../test-support/claude-child.js';
import { createToolBridge } from './mcp-bridge.js';
import { resetClaudeCliVersionCacheForTests } from './version.js';
// Registers the real `claude --version` probe the held-session check reads.
import './index.js';
import {
  CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE,
  TOOL_CHECK_VERSION_WAIT_MS,
  CLAUDE_CLI_SESSION_TURN_TIMEOUT_CODE,
  closeSession,
  createSession,
  getOrCreateSession,
  resetClaudeCliSessionsForTests,
  runSessionTurn,
  SESSION_IDLE_TIMEOUT_MS,
  SESSION_MAX_HELD,
  SESSION_TURN_TIMEOUT_MS,
} from './session.js';
import { classifyLlmError, type ToolDef } from '../index.js';

/** Recovers the REAL (unmocked) bridge's port + shared token the same
 * way the actual generated shim does — by reading the `--mcp-config`
 * JSON `createToolBridge` writes to disk, not from anything `ToolBridge`
 * exposes directly. Mirrors `mcp-bridge.test.ts`'s own `bridgePort` /
 * `bridgeToken` helpers (duplicated rather than imported — those are
 * private to that test file). */
async function bridgeConnectionInfo(bridge: {
  mcpConfigPath: string;
}): Promise<{ port: number; token: string }> {
  const configRaw = await readFile(bridge.mcpConfigPath, 'utf8');
  const config = JSON.parse(configRaw) as {
    mcpServers: Record<string, { args: string[]; env?: Record<string, string> }>;
  };
  const entry = config.mcpServers['llm-tools'];
  const script = await readFile(entry.args[0], 'utf8');
  const match = script.match(/const PORT = (\d+);/);
  if (!match) throw new Error('test setup: could not recover PORT from the generated shim');
  const token = entry.env?.LLM_BRIDGE_TOKEN;
  if (!token) throw new Error('test setup: could not recover LLM_BRIDGE_TOKEN from mcp-config');
  return { port: Number(match[1]), token };
}

/** Sends one newline-delimited `{id, name, arguments, token}` request
 * over a FRESH real socket to the bridge's real loopback port — exactly
 * what the generated shim does on a genuine `tools/call` from `claude`
 * — and returns the parsed response line. Same wire shape
 * `mcp-bridge.test.ts`'s own `sendToolCall` exercises standalone. */
function sendRealToolCall(
  port: number,
  request: { id: string; name: string; arguments: Record<string, unknown>; token: string }
): Promise<{
  id: string;
  result?: { content: { type: string; text: string }[]; isError: boolean };
}> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ port, host: '127.0.0.1' }, () => {
      socket.write(JSON.stringify(request) + '\n');
    });
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString();
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        try {
          resolve(JSON.parse(buf.slice(0, nl)));
        } catch (err) {
          reject(err);
        }
        socket.end();
      }
    });
    socket.on('error', reject);
  });
}

const ECHO_TOOL: ToolDef = {
  name: 'echo',
  description: 'echoes',
  input_schema: { type: 'object', properties: { text: { type: 'string' } } },
};

const NO_TOOLS = { tools: [], systemPrompt: 'sys', model: undefined };

/** The name the command lists the echo tool under: `mcp__<server>__<tool>`. */
const ECHO_NAME = 'mcp__llm-tools__echo';

/** The command's first event, listing the tools the session was given. */
const initLine = (names: string[]) => ({
  type: 'system',
  subtype: 'init',
  tools: names,
  mcp_servers: [],
});

const rejectionOf = (turn: Promise<unknown>) =>
  turn.then(
    () => {
      throw new Error('expected the turn to reject, and it resolved');
    },
    (err: unknown) => err as Error & Record<string, unknown>
  );

useScratchTmpdir();

describe('claude-cli session lifecycle (wave 2a)', () => {
  beforeEach(() => {
    mockSpawn.mockReset();
    resetClaudeCliSessionsForTests();
    resetClaudeCliVersionCacheForTests();
  });

  afterEach(() => {
    resetClaudeCliSessionsForTests();
    vi.useRealTimers();
  });

  it('createSession spawns nothing by itself', () => {
    createSession();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('createSession returns a fresh id each time', () => {
    expect(createSession().id).not.toBe(createSession().id);
  });

  describe('with CLAUDE_CONFIG_DIR set in the parent', () => {
    // The held-session spawn is built separately from chat()'s one-shot
    // spawn, so it needs its own coverage that the variable reaches it and
    // that the isolation flags are still there. Whether settings.json hooks
    // fire under --safe-mode is UNVERIFIED (see the CHANGELOG SECURITY entry).
    const spawnHeldWithConfigDir = async () => {
      const { child } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      vi.stubEnv('CLAUDE_CONFIG_DIR', '/custom/claude');
      try {
        await getOrCreateSession(createSession(), NO_TOOLS);
      } finally {
        vi.unstubAllEnvs();
      }
      const [, args, options] = mockSpawn.mock.calls[0];
      return { args: args as string[], options };
    };

    it('hands the held-session spawn the custom config dir', async () => {
      const { options } = await spawnHeldWithConfigDir();
      expect((options as { env: Record<string, string | undefined> }).env.CLAUDE_CONFIG_DIR).toBe(
        '/custom/claude'
      );
    });

    it.each(['--strict-mcp-config', '--safe-mode'])(
      'keeps %s on the held-session spawn',
      async (flag) => {
        const { args } = await spawnHeldWithConfigDir();
        expect(args).toContain(flag);
      }
    );

    it('keeps --disallowedTools * (the value, not just the flag) on the held-session spawn', async () => {
      const { args } = await spawnHeldWithConfigDir();
      expect(args[args.indexOf('--disallowedTools') + 1]).toBe('*');
    });
  });

  it('spawns claude with -p, then --system-prompt-file <path>, the stream-json flags and no --mcp-config when there are no tools', async () => {
    const { child } = fakeChild();
    mockSpawn.mockImplementationOnce(() => child);
    const session = createSession();

    await getOrCreateSession(session, NO_TOOLS);

    const [command, args] = mockSpawn.mock.calls[0];
    expect(command).toBe('claude');
    expect(args).toEqual([
      '-p',
      '--system-prompt-file',
      expect.any(String),
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--disallowedTools',
      '*',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--safe-mode',
    ]);
  });

  it('spawns a session with no tools in the platform temp directory', async () => {
    const { child } = fakeChild();
    mockSpawn.mockImplementationOnce(() => child);

    await getOrCreateSession(createSession(), NO_TOOLS);

    expect((mockSpawn.mock.calls[0][2] as { cwd: string }).cwd).toBe(tmpdir());
  });

  describe('system prompt file', () => {
    let realRm: typeof rm;
    let realWriteFile: typeof writeFile;

    beforeAll(async () => {
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      realRm = actual.rm;
      realWriteFile = actual.writeFile;
    });

    afterEach(() => {
      vi.mocked(rm).mockReset();
      vi.mocked(writeFile).mockReset();
      vi.mocked(createToolBridge).mockReset();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    /** A held session whose command is running, and what the command found in
     * its system prompt file when it was started. */
    async function startSession(systemPrompt = 'sys') {
      const { child, spawned } = queueRunningChild();
      const handle = createSession();
      await getOrCreateSession(handle, { tools: [], systemPrompt, model: undefined });
      return { child, handle, atSpawn: await spawned };
    }

    it("puts no part of the system prompt's text in the held session's argv", async () => {
      await startSession('first line\nsecond line');

      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args.filter((arg) => /first line|second line/.test(arg))).toEqual([]);
    });

    it("hands a 2 MiB system prompt to the held session's command byte for byte", async () => {
      // Above both the macOS 1 MiB total and the Linux 128 KiB per-argument
      // limit, so a prompt this size could not have gone in argv. A smaller
      // one would not show the limit is gone.
      const TWO_MIB = 2 * 1024 * 1024;
      const unit = 'é€😀x';
      const prompt = unit.repeat(Math.ceil(TWO_MIB / Buffer.byteLength(unit)));

      const { atSpawn } = await startSession(prompt);

      expect({ length: atSpawn.text.length, same: atSpawn.text === prompt }).toEqual({
        length: prompt.length,
        same: true,
      });
    });

    /** Resolves once the real `rm` of `dir` has finished, whether it succeeded
     * or failed. Every other path goes straight to the real `rm`. */
    const removalSettled = (dir: string) =>
      new Promise<void>((resolve) => {
        vi.mocked(rm).mockImplementation(async (path, options) => {
          try {
            return await realRm(path, options);
          } finally {
            if (path === dir) resolve();
          }
        });
      });

    type Ending = (child: FakeClaudeChild, handle: ReturnType<typeof createSession>) => unknown;

    it.each<[string, Ending]>([
      [
        'gone when closeSession ends it and the process exits',
        async (child, handle) => {
          await closeSession(handle);
          child.emit('close', null, 'SIGTERM');
        },
      ],
      ['gone when the process ends on its own', (child) => child.emit('close', 1, null)],
      [
        'gone when the process fails to spawn',
        (child) => child.emit('error', new Error('spawn claude ENOENT')),
      ],
    ])(
      'removes the system prompt directory once the held session ends — %s',
      async (_name, end) => {
        const { child, handle, atSpawn } = await startSession();
        const removed = removalSettled(atSpawn.dir);

        await end(child, handle);

        await removed;
        expect(existsSync(atSpawn.dir)).toBe(false);
      }
    );

    it("keeps the held session's directory 0700 and its file 0600 while the process runs", async () => {
      const { child, atSpawn } = await startSession();
      child.emit('close', 0, null);

      expect({ dirMode: atSpawn.dirMode, fileMode: atSpawn.fileMode }).toEqual({
        dirMode: 0o700,
        fileMode: 0o600,
      });
    });

    /** Whether `rm` has been called on `dir`. Known as soon as a removal
     * starts, where the file itself goes only some time later. */
    const removalStarted = (dir: string) => vi.mocked(rm).mock.calls.some(([path]) => path === dir);

    it("keeps the held session's system prompt file while its closed process has not exited", async () => {
      const { child, handle, atSpawn } = await startSession();

      await closeSession(handle);
      const removed = removalStarted(atSpawn.dir);
      child.emit('close', null, 'SIGTERM');

      expect(removed).toBe(false);
    });

    it('keeps the system prompt file when a started held process reports an error', async () => {
      const { child, atSpawn } = await startSession();
      child.pid = 4242;

      child.emit('error', new Error('kill EPERM'));
      const removed = removalStarted(atSpawn.dir);
      child.emit('close', null, 'SIGTERM');

      expect(removed).toBe(false);
    });

    it('leaves no directory when the held session system prompt file cannot be written', async () => {
      const parent = mkdtempSync(join(tmpdir(), 'claude-cli-session-test-'));
      vi.stubEnv('TMPDIR', parent);
      vi.mocked(writeFile).mockImplementation(async (path, data, options) => {
        if (String(path).includes('claude-cli-system-prompt-')) {
          throw new Error('ENOSPC: no space left on device');
        }
        return realWriteFile(path, data, options);
      });

      try {
        await getOrCreateSession(createSession(), NO_TOOLS).catch(() => {});

        expect(readdirSync(parent)).toEqual([]);
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    });

    it('warns naming the directory, and raises nothing, when it cannot be removed after the held process exits', async () => {
      let resolveWarned!: () => void;
      const warned = new Promise<void>((resolve) => {
        resolveWarned = resolve;
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => resolveWarned());
      const { child, atSpawn } = await startSession();
      vi.mocked(rm).mockImplementation(async (path, options) => {
        if (String(path).includes('claude-cli-system-prompt-')) {
          throw new Error('EPERM: operation not permitted');
        }
        return realRm(path, options);
      });
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);

      try {
        child.emit('close', 1, null);
        await warned;
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(atSpawn.dir));
        // Node reports an unhandled rejection only after the microtask queue
        // has drained, which one macrotask turn guarantees.
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off('unhandledRejection', onUnhandled);
        rmSync(atSpawn.dir, { recursive: true, force: true });
      }

      expect(unhandled).toEqual([]);
    });

    /** The rejection of a session started while the temporary directory does
     * not exist, so the file cannot be written. */
    async function startWithoutTmpdir() {
      vi.stubEnv('TMPDIR', join(tmpdir(), `claude-cli-no-such-dir-${Date.now()}`, 'tmp'));
      const handle = createSession();
      const error = await getOrCreateSession(handle, NO_TOOLS).then(
        () => {
          throw new Error('expected the session start to reject, and it resolved');
        },
        (err: unknown) => err as Error
      );
      return { handle, error };
    }

    it('fails with "claude-cli: session …: could not run the claude CLI — could not write the system prompt file" when the file cannot be written', async () => {
      const { handle, error } = await startWithoutTmpdir();

      expect(error.message.split(' under ')[0]).toBe(
        `claude-cli: session ${handle.id}: could not run the claude CLI — could not write the system prompt file`
      );
    });

    it("keeps the fs error as the cause when the held session's system prompt file cannot be written", async () => {
      const { error } = await startWithoutTmpdir();

      expect(error.cause).toMatchObject({ code: 'ENOENT' });
    });

    it('starts no held process when the file cannot be written', async () => {
      await startWithoutTmpdir();

      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('removes the system prompt directory when the tool bridge cannot be created', async () => {
      const parent = mkdtempSync(join(tmpdir(), 'claude-cli-session-test-'));
      vi.stubEnv('TMPDIR', parent);
      vi.mocked(createToolBridge).mockRejectedValueOnce(new Error('listen EPERM'));

      try {
        await getOrCreateSession(createSession(), {
          tools: [ECHO_TOOL],
          systemPrompt: 'sys',
          model: undefined,
        }).catch(() => {});

        expect(
          readdirSync(parent).filter((name) => name.startsWith('claude-cli-system-prompt-'))
        ).toEqual([]);
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    });
  });

  it('includes --mcp-config and --model when tools/model are supplied', async () => {
    const { child } = fakeChild();
    mockSpawn.mockImplementationOnce(() => child);
    const session = createSession();

    await getOrCreateSession(session, {
      tools: [ECHO_TOOL],
      systemPrompt: 'sys',
      model: 'claude-sonnet-5',
    });

    const [, args] = mockSpawn.mock.calls[0];
    expect(args).toContain('--mcp-config');
    const modelIndex = args.indexOf('--model');
    expect(args[modelIndex + 1]).toBe('claude-sonnet-5');
  });

  it('reuses the same process for a second call on the same handle with a compatible binding', async () => {
    const { child } = fakeChild();
    mockSpawn.mockImplementationOnce(() => child);
    const session = createSession();

    const s1 = await getOrCreateSession(session, NO_TOOLS);
    const s2 = await getOrCreateSession(session, NO_TOOLS);

    expect(s1).toBe(s2);
    expect(mockSpawn).toHaveBeenCalledTimes(1); // one process served both calls
  });

  it('refuses a rebind with a different systemPrompt/model/tools on a still-live handle', async () => {
    const { child } = fakeChild();
    mockSpawn.mockImplementationOnce(() => child);
    const session = createSession();
    await getOrCreateSession(session, { tools: [], systemPrompt: 'sys A', model: undefined });

    await expect(
      getOrCreateSession(session, { tools: [], systemPrompt: 'sys B', model: undefined })
    ).rejects.toThrow(/already bound to a different systemPrompt\/model\/tool set/);
    expect(mockSpawn).toHaveBeenCalledTimes(1); // no respawn attempted for an incompatible rebind
  });

  describe('dead-handle safety', () => {
    it('a handle that was never used spawns fresh', async () => {
      const { child } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      const session = createSession(); // never used before this call

      await getOrCreateSession(session, NO_TOOLS);

      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });

    it('presenting a handle whose process already exited respawns rather than erroring', async () => {
      const first = fakeChild();
      mockSpawn.mockImplementationOnce(() => first.child);
      const session = createSession();
      await getOrCreateSession(session, NO_TOOLS);

      // The process dies between turns — a real crash, not a call this
      // adapter made.
      first.child.emit('close', 1, null);

      const second = fakeChild();
      mockSpawn.mockImplementationOnce(() => second.child);
      const s2 = await getOrCreateSession(session, NO_TOOLS);

      expect(s2.child).toBe(second.child);
      expect(mockSpawn).toHaveBeenCalledTimes(2);
    });
  });

  describe('concurrent first use of a fresh handle', () => {
    it('two concurrent getOrCreateSession calls without tools spawn exactly one process', async () => {
      const { child } = fakeChild();
      mockSpawn.mockImplementation(() => child);
      const session = createSession();

      await Promise.all([
        getOrCreateSession(session, NO_TOOLS),
        getOrCreateSession(session, NO_TOOLS),
      ]);

      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });

    it('two getOrCreateSession calls fired without awaiting spawn exactly ONE process, not two — the check-then-act race a review caught', async () => {
      const { child } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      const session = createSession();

      // Fired back-to-back, WITHOUT awaiting between them — exactly the
      // shape the review's finding described: two calls racing past the
      // same check-then-act window on a handle that has never been used.
      // Real (unmocked) createToolBridge is deliberately in play here —
      // its genuine async fs/socket work is exactly what created the
      // window this test exists to close.
      const p1 = getOrCreateSession(session, {
        tools: [ECHO_TOOL],
        systemPrompt: 'sys',
        model: undefined,
      });
      const p2 = getOrCreateSession(session, {
        tools: [ECHO_TOOL],
        systemPrompt: 'sys',
        model: undefined,
      });

      const [s1, s2] = await Promise.all([p1, p2]);

      expect(s1).toBe(s2); // both calls got the SAME session, not two
      expect(mockSpawn).toHaveBeenCalledTimes(1); // exactly one process spawned
    });

    it('two getOrCreateSession calls on the same fresh handle with an INCOMPATIBLE second binding refuse the second, rather than silently rebinding mid-spawn', async () => {
      const { child } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      const session = createSession();

      const p1 = getOrCreateSession(session, {
        tools: [ECHO_TOOL],
        systemPrompt: 'sys A',
        model: undefined,
      });
      const p2 = getOrCreateSession(session, {
        tools: [], // deliberately different — the two calls disagree on binding
        systemPrompt: 'sys B',
        model: undefined,
      });
      p1.catch(() => {});
      p2.catch(() => {});

      const settled = await Promise.allSettled([p1, p2]);
      const fulfilled = settled.filter((r) => r.status === 'fulfilled');
      const rejected = settled.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(String(rejected[0].reason)).toMatch(
        /already bound to a different systemPrompt\/model\/tool/
      );
      expect(mockSpawn).toHaveBeenCalledTimes(1); // one spawn regardless of which call won
    });
  });

  describe('closeSession', () => {
    it('kills the live process behind a handle', async () => {
      const { child } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      const session = createSession();
      await getOrCreateSession(session, NO_TOOLS);

      await closeSession(session);

      expect(child.kill).toHaveBeenCalledTimes(1);
    });

    it('is a no-op on an unknown or already-closed handle', async () => {
      const session = createSession(); // never used
      await expect(closeSession(session)).resolves.toBeUndefined();
      await expect(closeSession(session)).resolves.toBeUndefined(); // idempotent
    });

    it("closing a session with a turn IN FLIGHT removes that turn's abort listener too, not just its watchdog — the killHeld leak a review caught", async () => {
      // A prior review REJECTED this wave: killHeld (called by
      // closeSession, among others) only ever did
      // `clearTimeout(pending.watchdog)` on a pending turn, never
      // `pending.teardown()` — so the SAME abort-listener leak
      // runSessionTurn's own settlement paths were fixed for earlier in
      // this wave was still reachable from OUTSIDE runSessionTurn,
      // through closeSession. This proves it's actually gone — not by
      // inferring it from child.kill's call count (closeSession kills
      // the process either way), but by asking node:events directly
      // whether the listener is still attached to the signal.
      const { child, wrote } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      const session = createSession();
      const controller = new AbortController();

      const pending = runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
        signal: controller.signal,
      });
      // Let the turn's async setup actually land — stdin written,
      // session.pending set, abort listener registered — before killing
      // the session out from under it.
      await wrote(1);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);

      await closeSession(session);
      await expect(pending).rejects.toThrow(/closed\/evicted while a turn was in flight/);
      expect(child.kill).toHaveBeenCalledTimes(1);

      // THE ACTUAL FIX BEING PROVEN.
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });
  });

  describe('turn execution (wave 2b)', () => {
    it('writes the turn as a stream-json user message line', async () => {
      const { child, written, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() => emitLine({ type: 'result', result: 'ok' }));
        return child;
      });
      const session = createSession();

      await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'hello',
        tools: [],
        maxToolCalls: 0,
      });

      expect(JSON.parse(written[0])).toEqual({
        type: 'user',
        message: { role: 'user', content: 'hello' },
      });
    });

    it('reuses the same process for a second turn on the same handle', async () => {
      const { child, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() => emitLine({ type: 'result', result: 'first' }));
        return child;
      });
      const session = createSession();

      const r1 = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });
      setImmediate(() => emitLine({ type: 'result', result: 'second' }));
      const r2 = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'b',
        tools: [],
        maxToolCalls: 0,
      });

      expect(r1.text).toBe('first');
      expect(r2.text).toBe('second');
      expect(mockSpawn).toHaveBeenCalledTimes(1); // one process served both turns
    });

    it('counts assistant stream events before the terminal result as the iteration proxy', async () => {
      const { child, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() => {
          emitLine({ type: 'assistant' });
          emitLine({ type: 'assistant' });
          emitLine({ type: 'result', result: 'done' });
        });
        return child;
      });
      const session = createSession();

      const r = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });

      expect(r.assistantEventCount).toBe(2);
    });

    it('ignores a malformed stream-json line rather than failing the turn', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { child, emitRaw, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() => {
          emitRaw('not json at all\n');
          emitLine({ type: 'result', result: 'ok' });
        });
        return child;
      });
      const session = createSession();

      const r = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });

      expect(r.text).toBe('ok');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('not valid'));
      warn.mockRestore();
    });

    it('throws when the terminal envelope reports is_error: true', async () => {
      const { child, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() =>
          emitLine({ type: 'result', is_error: true, subtype: 'error_max_turns', result: 'nope' })
        );
        return child;
      });
      const session = createSession();

      await expect(
        runSessionTurn({ session, systemPrompt: 'sys', message: 'a', tools: [], maxToolCalls: 0 })
      ).rejects.toThrow(/is_error: true.*nope/);
    });

    it('a process dying WHILE a turn is pending rejects that turn, rather than hanging', async () => {
      const { child } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() => child.emit('close', 1, null));
        return child;
      });
      const session = createSession();

      const pending = runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });

      await expect(pending).rejects.toThrow(/mid-turn/);
    });

    it('refuses a second turn on a handle that already has one in flight', async () => {
      const { child } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      const session = createSession();

      const first = runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });
      await expect(
        runSessionTurn({ session, systemPrompt: 'sys', message: 'b', tools: [], maxToolCalls: 0 })
      ).rejects.toThrow(/already has a turn in flight/);

      // Settle the first turn so it doesn't leak an unhandled rejection warning.
      child.emit('close', 1, null);
      await expect(first).rejects.toThrow();
    });
  });

  describe('tool-arming — the real embedded bridge, driven end-to-end', () => {
    // Every turn `armedTurn` started, so the teardown can settle it.
    const startedTurns: {
      session: ReturnType<typeof createSession>;
      turn: Promise<unknown>;
      wrote: (n: number) => Promise<void>;
    }[] = [];

    /** Resolves when the turn settles either way; handles its rejection. */
    const settled = (turn: Promise<unknown>) =>
      turn.then(
        () => undefined,
        () => undefined
      );

    afterEach(async () => {
      for (const { session, turn, wrote } of startedTurns) {
        await Promise.race([wrote(1), settled(turn)]);
        await closeSession(session);
        await settled(turn);
      }
      startedTurns.length = 0;
      vi.mocked(createToolBridge).mockReset();
    });

    const REFUSAL = {
      isError: true,
      content: [
        {
          type: 'text',
          text: "claude-cli: tool call refused: this session's tools have not been checked",
        },
      ],
    };
    const ECHOED = {
      isError: false,
      content: [{ type: 'text', text: 'echoed: {"text":"hello"}' }],
    };
    const ECHO_USE = { id: 'call-1', name: 'echo', input: { text: 'hello' } };

    // The turn arms the bridge before it writes the message to the command's
    // stdin, so the write is the public signal that the bridge is armed.
    async function armedTurn() {
      const fake = fakeChild();
      mockSpawn.mockImplementationOnce(() => fake.child);
      const session = createSession();

      const seenByExecutor: unknown[] = [];
      const turn = runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'call the tool',
        tools: [ECHO_TOOL],
        executor: async (use) => {
          seenByExecutor.push(use);
          return `echoed: ${JSON.stringify(use.input)}`;
        },
        maxToolCalls: 5,
      });
      startedTurns.push({ session, turn, wrote: fake.wrote });
      await Promise.race([
        fake.wrote(1),
        turn.then(
          () => {
            throw new Error('test setup: the turn settled before writing its message');
          },
          (err: unknown) => {
            throw err;
          }
        ),
      ]);

      const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
      const { port, token } = await bridgeConnectionInfo({
        mcpConfigPath: args[args.indexOf('--mcp-config') + 1],
      });

      const call = (id: string) =>
        sendRealToolCall(port, { id, name: 'echo', arguments: { text: 'hello' }, token });
      return { ...fake, turn, call, seenByExecutor };
    }

    /** One tool call sent before the command has emitted any line. */
    async function callBeforeInit() {
      const armedState = await armedTurn();
      queueClaudeOutput('2.1.339 (Claude Code)\n');
      const rejection = rejectionOf(armedState.turn);
      const callResp = await armedState.call('call-1');
      return { ...armedState, rejection, callResp };
    }

    /** One tool call sent after a matching `init`, then the turn's result. */
    async function callAfterInit() {
      const armedState = await armedTurn();
      armedState.emitLine(initLine([ECHO_NAME]));
      const callResp = await armedState.call('call-1');
      armedState.emitLine({ type: 'result', result: 'done' });
      const turnResult = await armedState.turn;
      return { ...armedState, callResp, turnResult };
    }

    /** Hands the next spawned session the real bridge with only `close` held, so
     * a call can reach the gate before the session's refusal has closed the
     * bridge, as in the review finding. The gate is not exported, so this is the
     * only way to reach it through the public path. A disarmed bridge answers
     * with different text ("no tool call is expected right now"), so the
     * `REFUSAL` text in the tests below can only come from the gate.
     * Returns the release of the real close. */
    function holdBridgeClose(): () => Promise<void> {
      let realClose: (() => Promise<void>) | undefined;
      vi.mocked(createToolBridge).mockImplementationOnce(async (...args) => {
        const actual = await vi.importActual<typeof import('./mcp-bridge.js')>('./mcp-bridge.js');
        const bridge = await actual.createToolBridge(...args);
        realClose = () => bridge.close();
        return { ...bridge, close: async () => {} };
      });
      return async () => {
        await realClose?.();
      };
    }

    /** A matching `init`, then the given later `init` lines, then one tool call,
     * with the bridge's close held; waits for the turn's rejection. */
    async function callAfterRefusingInits(...laterInits: Record<string, unknown>[]) {
      const release = holdBridgeClose();
      const armedState = await armedTurn();
      try {
        armedState.emitLine(initLine([ECHO_NAME]));
        queueClaudeOutput('2.1.339 (Claude Code)\n');
        const rejection = rejectionOf(armedState.turn);
        for (const line of laterInits) armedState.emitLine(line);
        const callResp = await armedState.call('call-1');
        await rejection;
        return { ...armedState, callResp };
      } finally {
        await release();
      }
    }

    /** A matching `init`, then one tool call, with the bridge's close held; the
     * turn then ends with a result. */
    async function callAfterMatchingInitWithCloseHeld() {
      const release = holdBridgeClose();
      const armedState = await armedTurn();
      try {
        armedState.emitLine(initLine([ECHO_NAME]));
        const callResp = await armedState.call('call-1');
        armedState.emitLine({ type: 'result', result: 'done' });
        await armedState.turn;
        return { ...armedState, callResp };
      } finally {
        await release();
      }
    }

    it('a tool call after a matching init and then an init listing Bash is refused and never reaches the executor', async () => {
      const { callResp, seenByExecutor } = await callAfterRefusingInits(
        initLine([ECHO_NAME, 'Bash'])
      );
      expect({ result: callResp.result, executed: seenByExecutor }).toEqual({
        result: REFUSAL,
        executed: [],
      });
    });

    it('a tool call after a matching init and then an unreadable init is refused and never reaches the executor', async () => {
      const { callResp, seenByExecutor } = await callAfterRefusingInits({
        ...initLine([]),
        tools: 'Bash',
      });
      expect({ result: callResp.result, executed: seenByExecutor }).toEqual({
        result: REFUSAL,
        executed: [],
      });
    });

    it('a tool call after a refusing init and then a matching init is refused and never reaches the executor', async () => {
      const { callResp, seenByExecutor } = await callAfterRefusingInits(
        initLine([ECHO_NAME, 'Bash']),
        initLine([ECHO_NAME])
      );
      expect({ result: callResp.result, executed: seenByExecutor }).toEqual({
        result: REFUSAL,
        executed: [],
      });
    });

    it('a tool call refused at the gate after a later init listing Bash makes no second refusal, so logs nothing', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await callAfterRefusingInits(initLine([ECHO_NAME, 'Bash']));
        expect(warn.mock.calls).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });

    it("a tool call after a matching init reaches the executor while the bridge's close is held", async () => {
      const { callResp } = await callAfterMatchingInitWithCloseHeld();
      expect(callResp.result).toEqual(ECHOED);
    });

    it('a tool call before any init is answered isError with the fixed refusal text', async () => {
      const { callResp, rejection } = await callBeforeInit();
      await rejection;
      expect(callResp.result).toEqual(REFUSAL);
    });

    it('a tool call before any init never reaches the executor', async () => {
      const { seenByExecutor, rejection } = await callBeforeInit();
      await rejection;
      expect(seenByExecutor).toEqual([]);
    });

    it('a tool call before any init fails the turn as no-init', async () => {
      const { rejection } = await callBeforeInit();
      expect(await rejection).toMatchObject({
        code: CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE,
        reason: 'no-init',
      });
    });

    // A refused session closes its bridge, so both calls are sent before either
    // is answered; the second finds the bridge disarmed and is refused by it.
    async function twoCallsBeforeInit() {
      const armedState = await armedTurn();
      queueClaudeOutput('2.1.339 (Claude Code)\n');
      const rejection = rejectionOf(armedState.turn);
      const [first, second] = await Promise.all([
        armedState.call('call-1'),
        armedState.call('call-2'),
      ]);
      await rejection;
      return { ...armedState, first, second };
    }

    it('a second tool call before any init is answered isError', async () => {
      const { second } = await twoCallsBeforeInit();
      expect(second.result?.isError).toBe(true);
    });

    it('a second tool call before any init does not refuse the session again', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { child } = await twoCallsBeforeInit();
        expect({ warned: warn.mock.calls.length, kills: child.kill.mock.calls.length }).toEqual({
          warned: 0,
          kills: 1,
        });
      } finally {
        warn.mockRestore();
      }
    });

    it("a tool call after a matching init is answered with the executor's output", async () => {
      const { callResp } = await callAfterInit();
      expect(callResp.result).toEqual(ECHOED);
    });

    it("a tool call after a matching init is returned in the turn's toolUses and toolResults", async () => {
      const { turnResult } = await callAfterInit();
      expect({ toolUses: turnResult.toolUses, toolResults: turnResult.toolResults }).toEqual({
        toolUses: [ECHO_USE],
        toolResults: [{ toolUseId: 'call-1', content: 'echoed: {"text":"hello"}', isError: false }],
      });
    });
  });

  describe('a held session with tools: init check', () => {
    const VERSION = '2.1.339 (Claude Code)';
    const RESULT = { type: 'result', result: 'ok' };

    const startToolTurn = (session: ReturnType<typeof createSession>) =>
      runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'hi',
        tools: [ECHO_TOOL],
        executor: async () => 'unused',
        maxToolCalls: 1,
      });

    /** A first turn with tools on a fresh session, spawned as a stand-in
     * that, once the turn is written, emits `lines`. `probe` queues the
     * stand-in for the `claude --version` run a mismatch then makes; queued
     * after the session's own spawn, as that is the order they are made in. */
    function driveToolTurn(lines: unknown[], probe: () => void = queueVersion) {
      const fake = fakeChild();
      mockSpawn.mockImplementationOnce(() => fake.child);
      probe();
      const session = createSession();
      const turn = startToolTurn(session);
      void fake.wrote(1).then(() => lines.forEach(fake.emitLine));
      return { ...fake, session, turn };
    }

    /** What `claude --version` answers the probe a mismatch makes. */
    const queueVersion = () => queueClaudeOutput(VERSION + '\n');
    const queueVersionFailure = () =>
      mockSpawn.mockImplementationOnce(() => {
        const { child } = fakeChild();
        queueMicrotask(() => child.emit('close', 1, null));
        return child;
      });

    it('spawns a session with tools with the decided flags', async () => {
      const { turn } = driveToolTurn([initLine([ECHO_NAME]), RESULT]);
      await turn;

      expect(mockSpawn.mock.calls[0][1]).toEqual([
        '-p',
        '--system-prompt-file',
        expect.any(String),
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--tools',
        '',
        '--allowedTools',
        ECHO_NAME,
        '--setting-sources',
        'project',
        '--strict-mcp-config',
        '--mcp-config',
        expect.any(String),
        '--no-session-persistence',
      ]);
    });

    it("spawns a session with tools in its system prompt file's directory", async () => {
      const { turn } = driveToolTurn([initLine([ECHO_NAME]), RESULT]);
      await turn;

      const [, args, options] = mockSpawn.mock.calls[0] as [string, string[], { cwd: string }];
      expect(options.cwd).toBe(dirname(args[args.indexOf('--system-prompt-file') + 1]));
    });

    it('an init listing exactly the declared tools lets the turn run', async () => {
      const { turn } = driveToolTurn([initLine([ECHO_NAME]), RESULT]);

      await expect(turn).resolves.toMatchObject({ text: 'ok' });
    });

    it('an init listing a tool beyond the declared ones fails the turn and names it', async () => {
      const { turn } = driveToolTurn([initLine([ECHO_NAME, 'Bash']), RESULT]);

      expect(await rejectionOf(turn)).toMatchObject({
        code: CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE,
        reason: 'tools-mismatch',
        unexpectedTools: ['Bash'],
        missingTools: [],
      });
    });

    it('an init missing a declared tool fails the turn and names it in its mcp__ form', async () => {
      const { turn } = driveToolTurn([initLine([]), RESULT]);

      expect(await rejectionOf(turn)).toMatchObject({
        code: CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE,
        reason: 'tools-mismatch',
        unexpectedTools: [],
        missingTools: [ECHO_NAME],
      });
    });

    it("a later turn's init listing a tool beyond the declared ones fails that turn", async () => {
      const first = driveToolTurn([initLine([ECHO_NAME]), RESULT]);
      await first.turn;
      const second = startToolTurn(first.session);
      void first.wrote(2).then(() => {
        first.emitLine(initLine([ECHO_NAME, 'Bash']));
        first.emitLine(RESULT);
      });

      expect(await rejectionOf(second)).toMatchObject({
        code: CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE,
        unexpectedTools: ['Bash'],
      });
    });

    it('a result before any init fails the turn as no-init', async () => {
      const { turn } = driveToolTurn([RESULT]);

      expect(await rejectionOf(turn)).toMatchObject({
        code: CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE,
        reason: 'no-init',
        missingTools: [ECHO_NAME],
      });
    });

    it('an assistant event before any init fails the turn as no-init', async () => {
      const { turn } = driveToolTurn([{ type: 'assistant' }, RESULT]);

      expect(await rejectionOf(turn)).toMatchObject({
        code: CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE,
        reason: 'no-init',
      });
    });

    it('an init whose tools is not a list of names fails the turn as init-unreadable', async () => {
      const { turn } = driveToolTurn([{ ...initLine([]), tools: 'Bash' }, RESULT]);

      expect(await rejectionOf(turn)).toMatchObject({
        code: CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE,
        reason: 'init-unreadable',
      });
    });

    it('an unreadable init says its tools list could not be read, not that no init came', async () => {
      const { turn } = driveToolTurn([{ ...initLine([]), tools: 'Bash' }, RESULT]);

      expect((await rejectionOf(turn)).message).toMatch(
        /init event whose tools list could not be read/
      );
    });

    it('a failed result before any init fails the turn as failed-before-init', async () => {
      const { turn } = driveToolTurn([{ type: 'result', is_error: true, result: 'Not logged in' }]);

      expect(await rejectionOf(turn)).toMatchObject({
        code: CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE,
        reason: 'failed-before-init',
      });
    });

    it('a failed-before-init message names a login failure as the cause and none of the command text', async () => {
      const { turn } = driveToolTurn([{ type: 'result', is_error: true, result: 'Not logged in' }]);

      const { message } = await rejectionOf(turn);
      expect({
        namesLogin: /start-up or login failure/.test(message),
        repeatsCommandText: message.includes('Not logged in'),
        offersVersionRemedy: message.includes('use a claude version'),
      }).toEqual({ namesLogin: true, repeatsCommandText: false, offersVersionRemedy: false });
    });

    it('the version in the message is quoted, so a control character in it is escaped', async () => {
      const { turn } = driveToolTurn([initLine([ECHO_NAME, 'Bash']), RESULT], () =>
        queueClaudeOutput('2.1.339\nINJECTED\n')
      );

      expect((await rejectionOf(turn)).message).toContain('claude "2.1.339\\nINJECTED"');
    });

    it('a mismatching init that arrives before the turn is written fails the turn with the typed error and logs nothing', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const fake = fakeChild();
        let writtenWhenEmitted = -1;
        mockSpawn.mockImplementationOnce(() => {
          queueMicrotask(() => {
            writtenWhenEmitted = fake.written.length;
            fake.emitLine(initLine([ECHO_NAME, 'Bash']));
          });
          return fake.child;
        });
        queueVersion();

        // session.ts decides warn-or-reject in one callback, before the rejection reaches here.
        const err = await rejectionOf(startToolTurn(createSession()));

        expect({
          code: err.code,
          unexpected: err.unexpectedTools,
          writtenWhenEmitted,
          writtenAtEnd: fake.written,
          warned: warn.mock.calls.length,
        }).toEqual({
          code: CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE,
          unexpected: ['Bash'],
          writtenWhenEmitted: 0,
          writtenAtEnd: [],
          warned: 0,
        });
      } finally {
        warn.mockRestore();
      }
    });

    it('an init listing a declared tool twice is accepted as listing exactly the declared tools', async () => {
      const { turn } = driveToolTurn([initLine([ECHO_NAME, ECHO_NAME]), RESULT]);

      await expect(turn).resolves.toMatchObject({ text: 'ok' });
    });

    it('a later turn with no fresh init runs on a session whose first init matched', async () => {
      const first = driveToolTurn([initLine([ECHO_NAME]), RESULT]);
      await first.turn;
      const second = startToolTurn(first.session);
      void first.wrote(2).then(() => first.emitLine(RESULT));

      await expect(second).resolves.toMatchObject({ text: 'ok' });
    });

    it('the mismatch message tells the reader what to do', async () => {
      const { turn } = driveToolTurn([initLine([ECHO_NAME, 'Bash']), RESULT]);

      expect((await rejectionOf(turn)).message).toMatch(
        /use a claude version the check passes on, or report/
      );
    });

    it("the failed session's process is killed", async () => {
      const { turn, child } = driveToolTurn([initLine([ECHO_NAME, 'Bash']), RESULT]);
      await rejectionOf(turn);

      expect(child.kill).toHaveBeenCalledTimes(1);
    });

    it('the process of a session refused as no-init is killed', async () => {
      const { turn, child } = driveToolTurn([RESULT]);
      await rejectionOf(turn);

      expect(child.kill).toHaveBeenCalledTimes(1);
    });

    it('the next call on the failed session spawns a new process', async () => {
      const { turn, session } = driveToolTurn([initLine([ECHO_NAME, 'Bash']), RESULT]);
      await rejectionOf(turn);
      const next = fakeChild();
      mockSpawn.mockImplementationOnce(() => next.child);

      const held = await getOrCreateSession(session, {
        tools: [ECHO_TOOL],
        systemPrompt: 'sys',
        model: undefined,
      });

      expect(held.child).toBe(next.child);
    });

    it('a mismatching init with no turn pending kills the process', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { child, emitLine } = fakeChild();
        mockSpawn.mockImplementationOnce(() => child);
        queueVersion();
        await getOrCreateSession(createSession(), {
          tools: [ECHO_TOOL],
          systemPrompt: 'sys',
          model: undefined,
        });

        emitLine(initLine([ECHO_NAME, 'Bash']));

        expect(child.kill).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('a mismatching init with no turn pending is logged with the code and the reason but no tool name or version', async () => {
      let resolveWarned!: () => void;
      const warned = new Promise<void>((resolve) => {
        resolveWarned = resolve;
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => resolveWarned());
      try {
        const { child, emitLine } = fakeChild();
        mockSpawn.mockImplementationOnce(() => child);
        queueVersion();
        await getOrCreateSession(createSession(), {
          tools: [ECHO_TOOL],
          systemPrompt: 'sys',
          model: undefined,
        });

        emitLine(initLine([ECHO_NAME, 'Bash']));

        await warned;
        expect(warn).toHaveBeenCalledTimes(1);
        const logged = String(warn.mock.calls[0][0]);
        expect({
          startsWithCode: logged.startsWith(`${CLAUDE_CLI_SESSION_TOOLS_MISMATCH_CODE}: `),
          namesReason: logged.includes('(tools-mismatch)'),
          leaks: [logged.includes('Bash'), logged.includes(ECHO_NAME), logged.includes(VERSION)],
        }).toEqual({ startsWithCode: true, namesReason: true, leaks: [false, false, false] });
      } finally {
        warn.mockRestore();
      }
    });

    it('a mismatching init followed by a result produces one refusal and no log', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { turn } = driveToolTurn([initLine([ECHO_NAME, 'Bash']), RESULT]);

        // session.ts decides warn-or-reject in one callback, before the rejection reaches here.
        const err = await rejectionOf(turn);

        expect({ reason: err.reason, warned: warn.mock.calls.length }).toEqual({
          reason: 'tools-mismatch',
          warned: 0,
        });
      } finally {
        warn.mockRestore();
      }
    });

    it('a tool name with a newline is escaped in the message and raw in the field', async () => {
      const { turn } = driveToolTurn([initLine([ECHO_NAME, 'Bash\nINJECTED']), RESULT]);

      const err = await rejectionOf(turn);

      expect({
        raw: err.unexpectedTools,
        messageHasNewline: err.message.includes('\n'),
        messageHasEscaped: err.message.includes('Bash\\nINJECTED'),
      }).toEqual({ raw: ['Bash\nINJECTED'], messageHasNewline: false, messageHasEscaped: true });
    });

    it("the mismatch error carries the stand-in's version", async () => {
      const { turn } = driveToolTurn([initLine([ECHO_NAME, 'Bash']), RESULT]);

      expect(await rejectionOf(turn)).toMatchObject({ cliVersion: VERSION });
    });

    it('the mismatch error says unknown when claude --version fails', async () => {
      const { turn } = driveToolTurn([initLine([ECHO_NAME, 'Bash']), RESULT], queueVersionFailure);

      const err = await rejectionOf(turn);
      expect({ cliVersion: err.cliVersion, message: err.message }).toEqual({
        cliVersion: undefined,
        message: expect.stringContaining('claude unknown '),
      });
    });

    /** A mismatch whose `claude --version` never answers, with only the timer
     * the error's wait for it is made of faked. Real timers and the probe's
     * child are put back here, not left to the outer `afterEach`. */
    async function withSilentVersionProbe(
      body: (turn: Promise<unknown>, isSettled: () => boolean) => Promise<void>
    ) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const probe = fakeChild();
      let resolveProbeSpawned!: () => void;
      const probeSpawned = new Promise<void>((resolve) => {
        resolveProbeSpawned = resolve;
      });
      try {
        const { turn } = driveToolTurn([initLine([ECHO_NAME, 'Bash']), RESULT], () =>
          mockSpawn.mockImplementationOnce(() => {
            resolveProbeSpawned();
            return probe.child;
          })
        );
        let settled = false;
        void turn.then(
          () => (settled = true),
          () => (settled = true)
        );
        await probeSpawned;
        await body(turn, () => settled);
      } finally {
        vi.useRealTimers();
        probe.child.emit('close', 1, null);
      }
    }

    it('a mismatch whose version has not arrived is still pending just before the bound', async () => {
      await withSilentVersionProbe(async (_turn, isSettled) => {
        vi.advanceTimersByTime(TOOL_CHECK_VERSION_WAIT_MS - 1);
        await new Promise((resolve) => setImmediate(resolve));

        expect(isSettled()).toBe(false);
      });
    });

    it('a mismatch whose version never arrives is refused at the bound with the version undefined', async () => {
      await withSilentVersionProbe(async (turn) => {
        vi.advanceTimersByTime(TOOL_CHECK_VERSION_WAIT_MS);

        expect((await rejectionOf(turn)).cliVersion).toBeUndefined();
      });
    });

    it('the mismatch error is not retryable', async () => {
      const { turn } = driveToolTurn([initLine([ECHO_NAME, 'Bash']), RESULT]);

      expect(classifyLlmError(await rejectionOf(turn))).toEqual({
        kind: 'other',
        retryable: false,
      });
    });

    // A session with no tools has the single-shot flags: they are pinned by the
    // `--strict-mcp-config`/`--safe-mode`/`--disallowedTools *` cases and the
    // full-argv case near the top of this file, its cwd by the `tmpdir()` case.
    it('a session with no tools runs its turn without being checked, whatever its init lists', async () => {
      const { child, wrote, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      const turn = runSessionTurn({
        session: createSession(),
        systemPrompt: 'sys',
        message: 'hi',
        tools: [],
        maxToolCalls: 0,
      });
      void wrote(1).then(() => {
        emitLine(initLine(['Bash']));
        emitLine(RESULT);
      });

      await expect(turn).resolves.toMatchObject({ text: 'ok' });
    });
  });

  describe('the per-turn watchdog', () => {
    it('kills the process and refuses rather than hanging when no terminal result event ever arrives', async () => {
      vi.useFakeTimers();
      const { child, wrote } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      const session = createSession();

      const pending = runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });
      // Nothing ever arrives on stdout for this turn.
      const assertion = expect(pending).rejects.toThrow(/timed out/);
      await wrote(1);
      await vi.advanceTimersByTimeAsync(SESSION_TURN_TIMEOUT_MS + 1);
      await assertion;
      expect(child.kill).toHaveBeenCalledTimes(1);
    });

    it('the timeout rejection is a plain Error carrying a code to recognise it by, which classifies as a timeout', async () => {
      vi.useFakeTimers();
      const { child, wrote } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      const session = createSession();

      const settled = runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      }).catch((e: unknown) => e);
      await wrote(1);
      await vi.advanceTimersByTimeAsync(SESSION_TURN_TIMEOUT_MS + 1);
      const rejection = await settled;

      expect(rejection).toBeInstanceOf(Error);
      expect((rejection as Error).name).toBe('Error');
      expect((rejection as Error & { code?: string }).code).toBe(
        CLAUDE_CLI_SESSION_TURN_TIMEOUT_CODE
      );
      expect(CLAUDE_CLI_SESSION_TURN_TIMEOUT_CODE).toBe('CLAUDE_CLI_SESSION_TURN_TIMEOUT');
      expect(classifyLlmError(rejection)).toEqual({ kind: 'timeout', retryable: true });
    });
  });

  describe('abortSignal', () => {
    it('throws the signal reason before spawning, when already aborted at entry', async () => {
      const controller = new AbortController();
      controller.abort(new Error('budget exceeded'));
      const session = createSession();

      await expect(
        runSessionTurn({
          session,
          systemPrompt: 'sys',
          message: 'a',
          tools: [],
          maxToolCalls: 0,
          signal: controller.signal,
        })
      ).rejects.toThrow('budget exceeded');
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('kills the held process and rejects with the signal reason when aborted mid-turn', async () => {
      const { child } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      const session = createSession();
      const controller = new AbortController();

      const pending = runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
        signal: controller.signal,
      });
      controller.abort(new Error('aborted mid-call'));

      await expect(pending).rejects.toThrow('aborted mid-call');
      expect(child.kill).toHaveBeenCalledTimes(1);
    });

    it('does NOT kill an already-resolved session when the same AbortController fires again afterward — the abort-listener-outlives-a-resolved-turn bug, fixed in wave 4', async () => {
      const { child, emitLine } = fakeChild();
      // setImmediate from inside spawn, not a synchronous emitLine call: the
      // line must arrive after session.pending is armed, or handleStreamLine's
      // 'no turn waiting' guard silently discards it.
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() => emitLine({ type: 'result', result: 'done' }));
        return child;
      });
      const session = createSession();
      const controller = new AbortController();

      const result = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
        signal: controller.signal,
      });
      expect(result.text).toBe('done');

      // The turn already resolved successfully via the normal result-line
      // path. A LATER abort on the SAME controller must not reach back and
      // kill the now-healthy session — before the fix, the abort listener
      // stayed armed past a successful resolution (only the synchronous
      // stdin-write-error path removed it), so this exact abort() would
      // have called child.kill() on a session that had nothing wrong with
      // it.
      controller.abort(new Error('late abort, unrelated to the already-finished turn'));

      expect(child.kill).not.toHaveBeenCalled();

      // And the session must still be genuinely usable for a second turn —
      // not just "not killed", but actually still serving.
      setImmediate(() => emitLine({ type: 'result', result: 'second' }));
      const r2 = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'b',
        tools: [],
        maxToolCalls: 0,
      });
      expect(r2.text).toBe('second');
      expect(mockSpawn).toHaveBeenCalledTimes(1); // one process served both turns
    });
  });

  describe('the confirmed real envelope shape', () => {
    // Taken, field-for-field, from a real operator-run invocation (see
    // session.ts's WIRE-SHAPE VERIFICATION HISTORY, above the
    // SESSION_TURN_TIMEOUT_MS declaration) that failed on expired OAuth.
    // Confirms two things at once: unmodeled fields don't break parsing,
    // and is_error — never subtype, which reads "success" right alongside
    // it — is what this file treats as the failure signal.
    const REAL_AUTH_FAILURE_ENVELOPE = {
      duration_api_ms: 0,
      stop_reason: 'stop_sequence',
      session_id: '71523995-3e20-4996-9149-7f41a76fa5a5',
      total_cost_usd: 0,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      modelUsage: {},
      permission_denials: [],
      terminal_reason: 'api_error',
      subagent_stats: { spawned: 0 },
      is_error: true,
      num_turns: 1,
      subtype: 'success',
      api_error_status: null,
      result: 'Failed to authenticate: OAuth session expired and could not be refreshed',
      type: 'result',
      duration_ms: 430,
      uuid: 'c321f6ed-ffa8-41b1-bae5-baa548d3940d',
      queued_turn_count: 0,
      result_index: 0,
    };

    it('throws on is_error:true even though subtype reads "success" — subtype is never the failure signal', async () => {
      const { child, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() => emitLine(REAL_AUTH_FAILURE_ENVELOPE));
        return child;
      });
      const session = createSession();

      await expect(
        runSessionTurn({ session, systemPrompt: 'sys', message: 'a', tools: [], maxToolCalls: 0 })
      ).rejects.toThrow(/is_error: true.*Failed to authenticate/);
    });

    it('does not choke on the unmodeled fields a real envelope carries alongside the ones this file reads', async () => {
      const { child, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() =>
          emitLine({ ...REAL_AUTH_FAILURE_ENVELOPE, is_error: false, result: 'ok' })
        );
        return child;
      });
      const session = createSession();

      const r = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });

      expect(r.text).toBe('ok');
      expect(r.stopReason).toBe('stop_sequence');
      expect(r.stopKind).toBe('stop_sequence');
    });

    it("a result that names no stop reason: stopReason stays 'end_turn' and stopKind is 'other'", async () => {
      const { child, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() => {
          const { stop_reason: _unnamed, ...envelope } = REAL_AUTH_FAILURE_ENVELOPE;
          emitLine({ ...envelope, is_error: false, result: 'ok' });
        });
        return child;
      });
      const session = createSession();

      const r = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });

      expect(r.stopReason).toBe('end_turn');
      expect(r.stopKind).toBe('other');
    });
  });

  describe('permissionDenials', () => {
    it('is an empty array when the envelope has no permission_denials field at all', async () => {
      const { child, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() => emitLine({ type: 'result', result: 'ok' }));
        return child;
      });
      const session = createSession();

      const r = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });

      expect(r.permissionDenials).toEqual([]);
    });

    it('keeps a populated entry raw and extracts a best-effort toolName — shape is UNCONFIRMED, never seen non-empty on a real invocation', async () => {
      const { child, emitLine } = fakeChild();
      const denial = { tool_name: 'Bash', reason: 'not allowed in this session' };
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() =>
          emitLine({ type: 'result', result: 'ok', permission_denials: [denial] })
        );
        return child;
      });
      const session = createSession();

      const r = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });

      expect(r.permissionDenials).toEqual([{ raw: denial, toolName: 'Bash' }]);
    });

    it('leaves toolName undefined — never guessed — when no candidate key holds a string', async () => {
      const { child, emitLine } = fakeChild();
      const denial = { code: 'PERMISSION_DENIED' };
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() =>
          emitLine({ type: 'result', result: 'ok', permission_denials: [denial] })
        );
        return child;
      });
      const session = createSession();

      const r = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });

      expect(r.permissionDenials).toEqual([{ raw: denial, toolName: undefined }]);
    });

    it('does not throw on a populated permission_denials — surfaced as data, per the is_error-only failure signal', async () => {
      const { child, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() =>
          emitLine({
            type: 'result',
            result: 'ok',
            is_error: false,
            permission_denials: [{ toolName: 'Bash' }],
          })
        );
        return child;
      });
      const session = createSession();

      await expect(
        runSessionTurn({ session, systemPrompt: 'sys', message: 'a', tools: [], maxToolCalls: 0 })
      ).resolves.toMatchObject({ text: 'ok' });
    });
  });

  describe('uuid / session_id / total_cost_usd parsing (#73 review finding: untested)', () => {
    it('surfaces uuid, sessionId and totalCostUsd from the terminal envelope, including the cache-creation 5m/1h split', async () => {
      const { child, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() =>
          emitLine({
            type: 'result',
            result: 'ok',
            uuid: 'turn-uuid-xyz',
            session_id: 'sess-abc',
            total_cost_usd: 0.0123,
            usage: {
              input_tokens: 5,
              output_tokens: 3,
              cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
            },
          })
        );
        return child;
      });
      const session = createSession();

      const r = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });

      expect(r.uuid).toBe('turn-uuid-xyz');
      expect(r.sessionId).toBe('sess-abc');
      expect(r.totalCostUsd).toBe(0.0123);
      expect(r.usage?.cache_creation?.ephemeral_5m_input_tokens).toBe(10);
      expect(r.usage?.cache_creation?.ephemeral_1h_input_tokens).toBe(20);
    });

    it('leaves uuid, sessionId and totalCostUsd undefined — never 0 or an empty string — when the envelope omits them', async () => {
      const { child, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() => emitLine({ type: 'result', result: 'ok' }));
        return child;
      });
      const session = createSession();

      const r = await runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });

      expect(r.uuid).toBeUndefined();
      expect(r.sessionId).toBeUndefined();
      expect(r.totalCostUsd).toBeUndefined();
      expect(r.usage?.cache_creation).toBeUndefined();
    });
  });

  describe('bounds', () => {
    it("does not evict a session while a turn is still in flight, even past the idle timeout — only the per-turn watchdog governs a turn's own length", async () => {
      vi.useFakeTimers();
      const { child, wrote, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      const session = createSession();

      const pending = runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });
      await wrote(1);
      // Advance well past the idle timeout while the turn is still pending —
      // a long single turn must stay safe; only a long GAP between turns
      // should ever trip the idle timer.
      await vi.advanceTimersByTimeAsync(SESSION_IDLE_TIMEOUT_MS + 1);
      expect(child.kill).not.toHaveBeenCalled();

      emitLine({ type: 'result', result: 'done' });
      const r = await pending;
      expect(r.text).toBe('done');
    });

    it('resumes the idle countdown only once a turn settles, so a gap AFTER that point does evict', async () => {
      vi.useFakeTimers();
      const { child, wrote, emitLine } = fakeChild();
      mockSpawn.mockImplementationOnce(() => child);
      const session = createSession();

      const p1 = runSessionTurn({
        session,
        systemPrompt: 'sys',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
      });
      await wrote(1);
      emitLine({ type: 'result', result: 'first' });
      await p1;

      await vi.advanceTimersByTimeAsync(SESSION_IDLE_TIMEOUT_MS + 1);
      expect(child.kill).toHaveBeenCalledTimes(1);
    });

    it('kills an idle session after SESSION_IDLE_TIMEOUT_MS and respawns fresh on the next use', async () => {
      vi.useFakeTimers();
      const first = fakeChild();
      mockSpawn.mockImplementationOnce(() => first.child);
      const session = createSession();
      await getOrCreateSession(session, NO_TOOLS);

      await vi.advanceTimersByTimeAsync(SESSION_IDLE_TIMEOUT_MS + 1);
      expect(first.child.kill).toHaveBeenCalledTimes(1);

      const second = fakeChild();
      mockSpawn.mockImplementationOnce(() => second.child);
      const s2 = await getOrCreateSession(session, NO_TOOLS);

      expect(s2.child).toBe(second.child);
      expect(mockSpawn).toHaveBeenCalledTimes(2);
    });

    it('evicts the least-recently-used session once more than SESSION_MAX_HELD are live', async () => {
      const children: ReturnType<typeof fakeChild>[] = [];
      const sessions = Array.from({ length: SESSION_MAX_HELD + 1 }, () => createSession());

      for (let i = 0; i < sessions.length; i++) {
        const c = fakeChild();
        children.push(c);
        mockSpawn.mockImplementationOnce(() => c.child);
        await getOrCreateSession(sessions[i], {
          tools: [],
          systemPrompt: `sys ${i}`, // distinct binding per handle — no incompatible-rebind collision
          model: undefined,
        });
      }

      // The FIRST session created (least recently used, since it was
      // never touched again) should have been evicted to make room.
      expect(children[0].child.kill).toHaveBeenCalledTimes(1);
      // The most recently used ones are still live.
      expect(children[children.length - 1].child.kill).not.toHaveBeenCalled();
    });

    it("evicting a session over capacity while it has a turn IN FLIGHT removes that turn's abort listener too — the same killHeld leak as closeSession's, reached via eviction instead", async () => {
      // `victim` is created FIRST and never touched again after its own
      // turn starts — the least-recently-used entry once SESSION_MAX_HELD
      // more sessions land after it, which is exactly what
      // evictOverCapacity picks, with NO check for an in-flight turn.
      const { child: victimChild, wrote } = fakeChild();
      mockSpawn.mockImplementationOnce(() => victimChild);
      const victim = createSession();
      const controller = new AbortController();
      const pendingTurn = runSessionTurn({
        session: victim,
        systemPrompt: 'victim',
        message: 'a',
        tools: [],
        maxToolCalls: 0,
        signal: controller.signal,
      });
      await wrote(1);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);

      // Fill up to (but not over) the cap with idle sessions — `victim`
      // stays the LRU-oldest throughout, since none of these touch it.
      for (let i = 0; i < SESSION_MAX_HELD - 1; i++) {
        const c = fakeChild();
        mockSpawn.mockImplementationOnce(() => c.child);
        await getOrCreateSession(createSession(), {
          tools: [],
          systemPrompt: `idle ${i}`,
          model: undefined,
        });
      }

      // One more pushes HELD over capacity — evictOverCapacity picks the
      // LRU-oldest (victim) regardless of its in-flight turn.
      const overflow = fakeChild();
      mockSpawn.mockImplementationOnce(() => overflow.child);
      await getOrCreateSession(createSession(), {
        tools: [],
        systemPrompt: 'overflow',
        model: undefined,
      });

      expect(victimChild.kill).toHaveBeenCalledTimes(1); // confirms victim really was the one evicted
      await expect(pendingTurn).rejects.toThrow(/closed\/evicted while a turn was in flight/);

      // THE ACTUAL FIX BEING PROVEN.
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });
  });
});
