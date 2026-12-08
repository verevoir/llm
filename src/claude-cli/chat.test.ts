import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_USAGE_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_OUTPUT_TOKENS,
  ATTR_VEREVOIR_CACHE_CREATION_EPHEMERAL_5M_INPUT_TOKENS,
  ATTR_VEREVOIR_CACHE_CREATION_EPHEMERAL_1H_INPUT_TOKENS,
  ATTR_VEREVOIR_COST_USD_REPORTED,
  ATTR_VEREVOIR_PROVIDER_REQUEST_ID,
  ATTR_VEREVOIR_SESSION_ID,
} from '../otel.js';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mock node:child_process's spawn before importing the adapter. Each test
// configures the fake child process's stdout/stderr/exit behaviour.
vi.mock('node:child_process', () => import('../test-support/claude-child.js'));

// The real file system, with `rm` and `writeFile` made replaceable so a test
// can fail the removal or the writing of the system prompt's file.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm), writeFile: vi.fn(actual.writeFile) };
});

import {
  spawn as mockSpawn,
  fakeClaudeChild as fakeChild,
  queueRunningChild,
  useScratchTmpdir,
  type FakeClaudeChild,
} from '../test-support/claude-child.js';
import {
  ALLOWED_ENV_VARS,
  allowedEnv,
  chat,
  CLAUDE_CLI_CREDENTIAL_ENV_VAR,
  CLAUDE_CLI_IDLE_TIMEOUT_CODE,
  PROVIDER,
  resetClaudeCliVersionCacheForTests,
} from './index.js';
import { setModelSpanSink, type ModelSpan, type TokenUsage } from '../index.js';

useScratchTmpdir();

// ── stream-json fixture helpers ──────────────────────────────────────────
// The real CLI's stdout, in --output-format stream-json, is one JSON
// object per line. These build exactly that shape rather than the single
// JSON blob every fixture used to be — matching what a real invocation
// actually produces (see index.ts's file header).

/** A `{"type":"system","subtype":"init",...}` line — the ONE event the
 * tool-safety check reads. `tools` defaults to `[]`, matching what a
 * correctly-behaving `--disallowedTools "*"` call should report; pass a
 * non-empty array to simulate the exact defect `--tools ""` had. */
function initLine(tools: string[] = []): string {
  return JSON.stringify({ type: 'system', subtype: 'init', tools, mcp_servers: [] }) + '\n';
}

/** A terminal `{"type":"result",...}` line carrying the given fields. */
function resultLine(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'result', ...fields }) + '\n';
}

/** A full, well-formed successful stream: an init line (empty tools, the
 * confirmed-correct case) followed by a result line. This is what
 * "a real, well-behaved call" looks like for every fixture that isn't
 * specifically testing the tool-safety check itself. */
function streamOutput(resultFields: Record<string, unknown> = {}, tools: string[] = []): string {
  return initLine(tools) + resultLine(resultFields);
}

/** Drive a fake child through a normal exit: emit stdout data, then close.
 * Always closes with a `null` signal — a real Node close event carries
 * `(exitCode, signal)` with exactly one of the two non-null, and every
 * ordinary exit in this suite is the exit-code half of that pair. */
function succeed(child: ReturnType<typeof fakeChild>['child'], stdout: string, exitCode = 0) {
  queueMicrotask(() => {
    child.stdout.emit('data', Buffer.from(stdout));
    child.emit('close', exitCode, null);
  });
}

function fail(child: ReturnType<typeof fakeChild>['child'], stderr: string, exitCode = 1) {
  queueMicrotask(() => {
    child.stderr.emit('data', Buffer.from(stderr));
    child.emit('close', exitCode, null);
  });
}

/** Drive a fake child through a signal-terminated close — the shape
 * `describeExit` (index.ts) exists to report distinguishably from a bare
 * null exit code. Used directly by the exit-signal tests below rather
 * than through `queueCall`/`queueFailingCall`, since neither of those
 * shapes a signal-terminated close. */
function queueClosingWith(exitCode: number | null, signal: NodeJS.Signals | null) {
  const { child, written } = fakeChild();
  mockSpawn.mockImplementationOnce(() => {
    queueMicrotask(() => child.emit('close', exitCode, signal));
    return child;
  });
  return { child, written };
}

/**
 * Queues ONE spawn invocation. The event emission (`succeed`/`fail`) is
 * scheduled INSIDE the mock implementation, at the moment `spawn()` is
 * actually called by the adapter — not at test-setup time. This matters
 * once a test chains two spawn calls (a main call, then the version
 * fallback): `runClaudeCli` attaches its 'data'/'close' listeners
 * synchronously, right after calling `spawn()`, with no `await` in
 * between — so as long as emission is scheduled at call-time, listeners
 * are always attached before the queued microtask fires. Scheduling the
 * emission at test-setup time instead (before `spawn()` for a LATER call
 * in the chain has even happened) races the listener attachment: the
 * event fires into an EventEmitter nobody is listening to yet, is lost,
 * and the adapter hangs waiting for a 'close' that already happened.
 */
function queueCall(stdout: string, exitCode = 0) {
  const { child, written } = fakeChild();
  mockSpawn.mockImplementationOnce(() => {
    succeed(child, stdout, exitCode);
    return child;
  });
  return { child, written };
}

/** Same call-time-deferred scheduling as {@link queueCall}, for a non-zero
 * exit. */
function queueFailingCall(stderr: string, exitCode = 1) {
  const { child, written } = fakeChild();
  mockSpawn.mockImplementationOnce(() => {
    fail(child, stderr, exitCode);
    return child;
  });
  return { child, written };
}

/** Same call-time-deferred scheduling as {@link queueCall}, for a
 * spawn-level failure (e.g. ENOENT) rather than a process exit. */
function queueErroringCall(err: Error) {
  const { child, written } = fakeChild();
  mockSpawn.mockImplementationOnce(() => {
    queueMicrotask(() => child.emit('error', err));
    return child;
  });
  return { child, written };
}

/** `claude --version`'s real relayed output — see index.ts's `parseVersionOutput`. */
const DEFAULT_VERSION_OUTPUT = '2.1.243 (Claude Code)';

/**
 * Queues the main `-p` call to succeed with `mainStdout`, followed by the
 * `claude --version` fallback call this adapter makes on every real call —
 * the confirmed real payload never carries a version field of its own (see
 * index.ts's file header), so the fallback spawn is now unconditional, not
 * merely a possibility a test fixture needs to trigger. Returns the main
 * call's `written` stdin array, matching what tests asserted before this
 * adapter gained the version fallback.
 */
function mockSuccessfulCall(mainStdout: string, opts: { versionOutput?: string } = {}) {
  const main = queueCall(mainStdout);
  queueCall(opts.versionOutput ?? DEFAULT_VERSION_OUTPUT);
  return { written: main.written };
}

// ── GenAI spans (stacked on #70's withGenAISpan) ────────────────────────
// Registered once for this block, mirroring src/otel.test.ts's own
// lifecycle — `@opentelemetry/api`'s global tracer provider accepts one
// registration per process, so each test resets the in-memory exporter
// rather than re-registering a provider.
describe('claudeCli.chat — GenAI spans', () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;

  beforeAll(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
  });

  afterAll(async () => {
    await provider.shutdown();
  });

  beforeEach(() => {
    exporter.reset();
  });

  it('records a CLIENT span with the GenAI + cache-split + cost attributes on a success that reports them', async () => {
    mockSuccessfulCall(
      streamOutput({
        result: 'ok',
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 30,
          cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
        },
        total_cost_usd: 0.0042,
        session_id: 'sess_abc123',
      })
    );

    const reply = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

    expect(reply.usage.cacheCreationEphemeral5mInputTokens).toBe(10);
    expect(reply.usage.cacheCreationEphemeral1hInputTokens).toBe(20);
    expect(reply.usage.costUsdReported).toBe(0.0042);
    expect(reply.usage.providerRequestId).toBe('sess_abc123');
    // One-shot: session_id genuinely is unique per call there and is kept
    // as providerRequestId (above) — but it must NOT also be surfaced as
    // TokenUsage.sessionId, which exists only to correlate turns on a HELD
    // session (#73 review finding: untested).
    expect(reply.usage.sessionId).toBeUndefined();

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const span = spans[0];
    expect(span.name).toMatch(/^chat /);
    expect(span.attributes[ATTR_GEN_AI_PROVIDER_NAME]).toBe('anthropic');
    // Input + cache read + cache write: 10 + 0 + 30 (see src/otel.ts's header).
    expect(span.attributes[ATTR_GEN_AI_USAGE_INPUT_TOKENS]).toBe(40);
    expect(span.attributes[ATTR_GEN_AI_USAGE_OUTPUT_TOKENS]).toBe(5);
    expect(span.attributes[ATTR_VEREVOIR_CACHE_CREATION_EPHEMERAL_5M_INPUT_TOKENS]).toBe(10);
    expect(span.attributes[ATTR_VEREVOIR_CACHE_CREATION_EPHEMERAL_1H_INPUT_TOKENS]).toBe(20);
    expect(span.attributes[ATTR_VEREVOIR_COST_USD_REPORTED]).toBe(0.0042);
    expect(span.attributes[ATTR_VEREVOIR_PROVIDER_REQUEST_ID]).toBe('sess_abc123');
    expect(Object.keys(span.attributes)).not.toContain(ATTR_VEREVOIR_SESSION_ID);
  });

  it('omits the cache-split + cost + request-id span attributes on a success that does not report them', async () => {
    mockSuccessfulCall(
      streamOutput({
        result: 'ok',
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      })
    );

    const reply = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

    expect(reply.usage.cacheCreationEphemeral5mInputTokens).toBeUndefined();
    expect(reply.usage.cacheCreationEphemeral1hInputTokens).toBeUndefined();
    expect(reply.usage.costUsdReported).toBeUndefined();
    expect(reply.usage.providerRequestId).toBeUndefined();

    const span = exporter.getFinishedSpans()[0];
    expect(Object.keys(span.attributes)).not.toContain(
      ATTR_VEREVOIR_CACHE_CREATION_EPHEMERAL_5M_INPUT_TOKENS
    );
    expect(Object.keys(span.attributes)).not.toContain(
      ATTR_VEREVOIR_CACHE_CREATION_EPHEMERAL_1H_INPUT_TOKENS
    );
    expect(Object.keys(span.attributes)).not.toContain(ATTR_VEREVOIR_COST_USD_REPORTED);
    expect(Object.keys(span.attributes)).not.toContain(ATTR_VEREVOIR_PROVIDER_REQUEST_ID);
  });

  it('marks the span ERROR and rethrows unchanged when the CLI call fails', async () => {
    queueFailingCall('unknown flag', 2);

    await expect(
      chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
    ).rejects.toThrow();

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(SpanStatusCode.ERROR);
  });

  it("never lets the CLI's is_error result text reach the span — the caller still sees it (0.34.0 privacy fix)", async () => {
    // This inner describe block never resets mockSpawn/the version cache
    // between tests (only the OUTER 'claudeCli.chat' describe's beforeEach
    // does) — an earlier test's mockSuccessfulCall queues a version-fallback
    // spawn that the (now-cached) version never consumes, leaving it to leak
    // into whichever test's spawn call comes next. Reset both explicitly so
    // this test's single queued call is the one it actually gets.
    mockSpawn.mockReset();
    resetClaudeCliVersionCacheForTests();
    queueCall(
      streamOutput({
        is_error: true,
        subtype: 'error_max_turns',
        result: 'SECRET-RESPONSE-TEXT',
      })
    );

    await expect(
      chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
    ).rejects.toThrow(/SECRET-RESPONSE-TEXT/);

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const span = spans[0];
    expect(span.status.code).toBe(SpanStatusCode.ERROR);

    const exceptionEvent = span.events.find((e) => e.name === 'exception');
    expect(exceptionEvent).toBeDefined();
    const eventAttrs = exceptionEvent!.attributes ?? {};
    for (const value of Object.values(eventAttrs)) {
      expect(String(value)).not.toContain('SECRET-RESPONSE-TEXT');
    }
    expect(eventAttrs['exception.stacktrace']).toBeUndefined();
    expect(span.status.message).not.toContain('SECRET-RESPONSE-TEXT');
  });
});

describe('claudeCli.chat', () => {
  const originalApiKey = process.env.ANTHROPIC_API_KEY;
  const originalAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
  const originalUseBedrock = process.env.CLAUDE_CODE_USE_BEDROCK;
  const originalUseVertex = process.env.CLAUDE_CODE_USE_VERTEX;

  beforeEach(() => {
    mockSpawn.mockReset();
    // Every test starts with no cached version — otherwise a test earlier
    // in this file would leave a value in the process-wide cache and later
    // tests would silently skip the fallback spawn they expect to see.
    resetClaudeCliVersionCacheForTests();
  });

  afterEach(() => {
    setModelSpanSink(null);
    if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalApiKey;
    if (originalAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
    else process.env.ANTHROPIC_AUTH_TOKEN = originalAuthToken;
    if (originalUseBedrock === undefined) delete process.env.CLAUDE_CODE_USE_BEDROCK;
    else process.env.CLAUDE_CODE_USE_BEDROCK = originalUseBedrock;
    if (originalUseVertex === undefined) delete process.env.CLAUDE_CODE_USE_VERTEX;
    else process.env.CLAUDE_CODE_USE_VERTEX = originalUseVertex;
  });

  it('spawns "claude" with -p, then --system-prompt-file <path>, --disallowedTools "*" (not --tools ""), stream-json in+out, strict MCP isolation, no persistence, safe-mode', async () => {
    mockSuccessfulCall(streamOutput({ result: 'ok' }));

    await chat({ systemPrompt: 'you are a lens', turns: [{ role: 'user', content: 'diff here' }] });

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

  it('never passes --tools at all — the fixed defect must not reappear under a different flag name', async () => {
    mockSuccessfulCall(streamOutput({ result: 'ok' }));

    await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

    const [, args] = mockSpawn.mock.calls[0];
    expect(args).not.toContain('--tools');
  });

  it('never passes --allowedTools — confirmed additive on top of the CLI default, not a restriction', async () => {
    mockSuccessfulCall(streamOutput({ result: 'ok' }));

    await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

    const [, args] = mockSpawn.mock.calls[0];
    expect(args).not.toContain('--allowedTools');
  });

  describe('model pinning', () => {
    it('does not pass --model when options.model is not set — unchanged, unpinned behaviour', async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok' }));

      await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      const [, args] = mockSpawn.mock.calls[0];
      expect(args).not.toContain('--model');
    });

    it('passes --model <id> verbatim when options.model is set', async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok' }));

      await chat({
        systemPrompt: 'sys',
        turns: [{ role: 'user', content: 'q' }],
        model: 'claude-sonnet-5',
      });

      const [, args] = mockSpawn.mock.calls[0];
      const modelIndex = args.indexOf('--model');
      expect(modelIndex).toBeGreaterThan(-1);
      expect(args[modelIndex + 1]).toBe('claude-sonnet-5');
    });
  });

  describe('isolation from project/local configuration', () => {
    it('always passes --strict-mcp-config, so no MCP server outside an explicit --mcp-config can reach the call', async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok' }));

      await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      const [, args] = mockSpawn.mock.calls[0];
      expect(args).toContain('--strict-mcp-config');
    });

    it("spawns with cwd set to the platform temp directory, never the caller's own working directory", async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok' }));

      await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      const spawnOptions = mockSpawn.mock.calls[0][2] as { cwd: string };
      expect(spawnOptions.cwd).toBe(tmpdir());
      // The load-bearing half: proving this differs from the test process's
      // OWN cwd (this repository's root, during this suite's run — exactly
      // the directory whose CLAUDE.md/.mcp.json this isolation exists to
      // keep out) rules out a mutant that silently swaps tmpdir() for
      // process.cwd(), which the first assertion alone could not catch if
      // the two ever happened to coincide.
      expect(spawnOptions.cwd).not.toBe(process.cwd());
    });

    it('sets cwd on the claude --version fallback spawn too, not only the main call', async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok' }));

      await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      const versionSpawnOptions = mockSpawn.mock.calls[1][2] as { cwd: string };
      expect(versionSpawnOptions.cwd).toBe(tmpdir());
    });
  });

  it('writes the single turn content to stdin as one stream-json user message line', async () => {
    const { written } = mockSuccessfulCall(streamOutput({ result: 'ok' }));

    await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'the diff text' }] });

    expect(written.join('')).toBe(
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'the diff text' } }) + '\n'
    );
  });

  it('joins multiple turns as a labelled transcript, still sent as one stream-json line', async () => {
    const { written } = mockSuccessfulCall(streamOutput({ result: 'ok' }));

    await chat({
      systemPrompt: 'sys',
      turns: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'reply' },
      ],
    });

    expect(written.join('')).toBe(
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: '## user\nfirst\n\n## assistant\nreply' },
      }) + '\n'
    );
  });

  it('spawns claude with exactly the allowlisted environment, never a copy of the full parent env', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-should-never-reach-the-child';
    mockSuccessfulCall(streamOutput({ result: 'ok' }));

    await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

    const spawnOptions = mockSpawn.mock.calls[0][2] as { env: Record<string, string | undefined> };
    expect(spawnOptions.env).toEqual(allowedEnv(process.env));
    expect(spawnOptions.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  describe('allowedEnv', () => {
    // A realistic caller environment: the one credential this adapter
    // reads, the base names every process needs, and a pile of things it
    // must never see — the operator's own billed key, an unrelated cloud
    // credential, an SSH agent socket, a CI token. None of
    // PATH/HOME/TMPDIR/CLAUDE_CODE_OAUTH_TOKEN is what this block is
    // pinning; UNDECLARED is — this is the mutation target for the
    // denylist-to-allowlist fix: a version that merely names its
    // permitted set but still spreads the source through underneath has
    // every one of these still leaking.
    const CALLER_ENV: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/it',
      TMPDIR: '/tmp',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-should-reach-the-child',
      ANTHROPIC_API_KEY: 'sk-should-never-reach-the-child',
      ANTHROPIC_API_KEY_FILE: '/path/should-never-reach-the-child',
      ANTHROPIC_AUTH_TOKEN: 'sk-should-never-reach-the-child',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1',
      AWS_SECRET_ACCESS_KEY: 'aws-should-never-reach-the-child',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      GITHUB_TOKEN: 'gh-should-never-reach-the-child',
    };

    it('carries every ALLOWED_ENV_VARS name that is present in the source', () => {
      const child = allowedEnv(CALLER_ENV);
      for (const key of ALLOWED_ENV_VARS) {
        expect(child[key]).toBe(CALLER_ENV[key]);
      }
    });

    it('does not let an undeclared variable in the source reach the child, however sensitive — including every name the old denylist used to strip by name', () => {
      const child = allowedEnv(CALLER_ENV);
      expect(child.ANTHROPIC_API_KEY).toBeUndefined();
      expect(child.ANTHROPIC_API_KEY_FILE).toBeUndefined();
      expect(child.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(child.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
      expect(child.CLAUDE_CODE_USE_VERTEX).toBeUndefined();
      expect(child.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(child.SSH_AUTH_SOCK).toBeUndefined();
      expect(child.GITHUB_TOKEN).toBeUndefined();
      // Nothing beyond ALLOWED_ENV_VARS reached the child at all — not just
      // the eight named above.
      // CALLER_ENV does not set CLAUDE_CONFIG_DIR, so it is absent here.
      expect(Object.keys(child).sort()).toEqual([
        'CLAUDE_CODE_OAUTH_TOKEN',
        'HOME',
        'PATH',
        'TMPDIR',
      ]);
    });

    it('passes CLAUDE_CONFIG_DIR to the child when the parent sets it', () => {
      const child = allowedEnv({ ...CALLER_ENV, CLAUDE_CONFIG_DIR: '/custom/claude' });
      expect(child.CLAUDE_CONFIG_DIR).toBe('/custom/claude');
    });

    it('leaves CLAUDE_CONFIG_DIR absent when the parent does not set it', () => {
      const child = allowedEnv(CALLER_ENV);
      expect('CLAUDE_CONFIG_DIR' in child).toBe(false);
    });

    it('allowedEnv adds no names beyond the five approved ones, even with a near-miss set', () => {
      const child = allowedEnv({
        ...CALLER_ENV,
        CLAUDE_CONFIG_DIR: '/custom/claude',
        CLAUDE_CONFIG: 'near-miss-name',
      });
      expect(Object.keys(child).sort()).toEqual([
        'CLAUDE_CODE_OAUTH_TOKEN',
        'CLAUDE_CONFIG_DIR',
        'HOME',
        'PATH',
        'TMPDIR',
      ]);
    });

    it('ALLOWED_ENV_VARS is exactly the five approved names', () => {
      expect([...ALLOWED_ENV_VARS].sort()).toEqual([
        'CLAUDE_CODE_OAUTH_TOKEN',
        'CLAUDE_CONFIG_DIR',
        'HOME',
        'PATH',
        'TMPDIR',
      ]);
    });

    // What IS enforceable about a custom config dir's settings.json (hooks,
    // MCP servers). Whether the CLI still RUNS those hooks under
    // --safe-mode is UNVERIFIED here (see the CHANGELOG SECURITY entry);
    // this pins only that this adapter never drops the flags meant to stop
    // them when CLAUDE_CONFIG_DIR is set.
    // Scope: chat()'s one-shot spawn and the `claude --version` probe. The
    // held-session spawn is covered in session.test.ts.
    const spawnWithConfigDir = async () => {
      mockSpawn.mockReset();
      resetClaudeCliVersionCacheForTests();
      vi.stubEnv('CLAUDE_CONFIG_DIR', '/custom/claude');
      try {
        mockSuccessfulCall(streamOutput({ result: 'ok' }));
        await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });
      } finally {
        vi.unstubAllEnvs();
      }
      // Find each spawn by its argv, not by position: the probe is the call
      // whose args are exactly ['--version']; the main call is the other one.
      const isProbe = (call: unknown[]) =>
        JSON.stringify(call[1]) === JSON.stringify(['--version']);
      const [, args, options] = mockSpawn.mock.calls.find((c) => !isProbe(c))!;
      const versionOptions = mockSpawn.mock.calls.find((c) => isProbe(c))![2];
      return { args: args as string[], options, versionOptions };
    };

    it('hands the one-shot spawn the custom config dir', async () => {
      const { options } = await spawnWithConfigDir();
      expect((options as { env: Record<string, string | undefined> }).env.CLAUDE_CONFIG_DIR).toBe(
        '/custom/claude'
      );
    });

    it('hands the claude --version probe the custom config dir', async () => {
      const { versionOptions } = await spawnWithConfigDir();
      expect(
        (versionOptions as { env: Record<string, string | undefined> }).env.CLAUDE_CONFIG_DIR
      ).toBe('/custom/claude');
    });

    it('keeps --strict-mcp-config on the one-shot spawn when CLAUDE_CONFIG_DIR is set', async () => {
      const { args } = await spawnWithConfigDir();
      expect(args).toContain('--strict-mcp-config');
    });

    it('keeps --safe-mode on the one-shot spawn when CLAUDE_CONFIG_DIR is set', async () => {
      const { args } = await spawnWithConfigDir();
      expect(args).toContain('--safe-mode');
    });

    it('keeps --disallowedTools * on the one-shot spawn when CLAUDE_CONFIG_DIR is set', async () => {
      const { args } = await spawnWithConfigDir();
      expect(args[args.indexOf('--disallowedTools') + 1]).toBe('*');
    });

    it('carries the subscription credential by name — CLAUDE_CODE_OAUTH_TOKEN specifically', () => {
      expect(ALLOWED_ENV_VARS).toContain(CLAUDE_CLI_CREDENTIAL_ENV_VAR);
      expect(allowedEnv(CALLER_ENV)[CLAUDE_CLI_CREDENTIAL_ENV_VAR]).toBe(
        CALLER_ENV[CLAUDE_CLI_CREDENTIAL_ENV_VAR]
      );
    });

    it('omits an allowed name the source simply does not have, rather than inventing it', () => {
      const child = allowedEnv({ PATH: '/usr/bin' });
      expect(child.HOME).toBeUndefined();
      expect(child[CLAUDE_CLI_CREDENTIAL_ENV_VAR]).toBeUndefined();
      expect(child.PATH).toBe('/usr/bin');
    });

    it('leaves the original object untouched — a copy, not a mutation', () => {
      allowedEnv(CALLER_ENV);
      expect(CALLER_ENV.ANTHROPIC_API_KEY).toBe('sk-should-never-reach-the-child');
    });
  });

  it('reports route as the constant subscription-oauth', async () => {
    mockSuccessfulCall(streamOutput({ result: 'ok' }));

    const result = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

    expect(result.usage.route).toBe('subscription-oauth');
    expect(result.usage.provider).toBe(PROVIDER);
  });

  it('extracts the reply text from the confirmed "result" field of the terminal result event', async () => {
    mockSuccessfulCall(
      streamOutput({
        result: 'VERDICT: rejected\nFINDING: something is wrong',
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5 },
      })
    );

    const result = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

    expect(result.content).toBe('VERDICT: rejected\nFINDING: something is wrong');
    expect(result.usage.inputTokens).toBe(100);
    expect(result.usage.outputTokens).toBe(20);
    expect(result.usage.cacheReadInputTokens).toBe(5);
  });

  it('falls back to raw stdout as text and warns when no result event carries a string "result" field', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A well-formed init line, but the "result" event carries no usable
    // "result" field — an unrecognised terminal shape.
    mockSuccessfulCall(initLine() + resultLine({ something_else: 'entirely' }));

    const result = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

    expect(result.content).toBe(initLine() + resultLine({ something_else: 'entirely' }));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('did not carry a'));
    warn.mockRestore();
  });

  it('throws — via the tool-safety check — rather than treating fully non-JSON stdout as a usable reply', async () => {
    // No parseable events at all means no init event either, so this hits
    // the tool-safety refusal before ever reaching text extraction — the
    // correct behaviour: an unparseable stream cannot be trusted.
    mockSuccessfulCall('plain text reply, not json at all');

    await expect(
      chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
    ).rejects.toThrow(/could not verify the promised zero-built-in-tools property/);
  });

  it('fires onUsage with the shaped usage record', async () => {
    mockSuccessfulCall(streamOutput({ usage: { input_tokens: 7, output_tokens: 3 } }));
    const onUsage = vi.fn<(u: TokenUsage) => Promise<void>>(async () => {});

    await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }], onUsage });

    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage.mock.calls[0][0].inputTokens).toBe(7);
  });

  it('throws, naming the exit code and stderr, on a non-zero exit', async () => {
    queueFailingCall('auth failed: no session', 1);

    await expect(
      chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
    ).rejects.toThrow(/exited with code 1.*auth failed: no session/);
  });

  /** Same call-time-deferred scheduling as {@link queueFailingCall}, but for
   * a non-zero exit that ALSO carries stdout — the shape this fix exists
   * to recover from: `claude -p`'s own result event reaches stdout even
   * when the process exits non-zero, and until this fix `chat()` never
   * read it at all. */
  function queueFailingCallWithStdout(stdout: string, stderr: string, exitCode = 1) {
    const { child, written } = fakeChild();
    mockSpawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(stdout));
        if (stderr) child.stderr.emit('data', Buffer.from(stderr));
        child.emit('close', exitCode, null);
      });
      return child;
    });
    return { child, written };
  }

  // THE ESCAPED DEFECT this block exists to regress. `claude -p`'s
  // commonest real failure — not logged in — exits 1 with EMPTY stderr;
  // the actual reason lives only in stdout's own terminal result event,
  // under `result`. Before this fix, the non-zero-exit branch never read
  // stdout at all, so this surfaced as the content-free "claude -p exited
  // with code 1" and the real reason was silently dropped.
  describe('recovering the failure reason from stdout on a non-zero exit', () => {
    it('recovers "Not logged in · Please run /login" from the terminal result event when stderr is empty', async () => {
      queueFailingCallWithStdout(
        resultLine({ is_error: true, result: 'Not logged in · Please run /login' }),
        '',
        1
      );

      await expect(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
      ).rejects.toThrow(/exited with code 1: Not logged in · Please run \/login/);
    });

    it('recovers any "result" text on stdout on a non-zero exit, not only the not-logged-in case', async () => {
      queueFailingCallWithStdout(
        resultLine({
          is_error: true,
          subtype: 'error_permission',
          result: 'permission denied by policy',
        }),
        '',
        1
      );

      await expect(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
      ).rejects.toThrow(/exited with code 1: permission denied by policy/);
    });

    it('falls back to raw stdout when stdout on a non-zero exit is not valid JSON', async () => {
      queueFailingCallWithStdout('claude: fatal: disk full', '', 1);

      await expect(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
      ).rejects.toThrow(/exited with code 1: claude: fatal: disk full/);
    });

    it('appends stderr when it adds information the recovered stdout reason did not already carry', async () => {
      queueFailingCallWithStdout(
        resultLine({ is_error: true, result: 'Not logged in · Please run /login' }),
        'child process wrote to a closed stream',
        1
      );

      const error = await rejectionOf(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
      );
      expect(error.message).toContain('Not logged in · Please run /login');
      expect(error.message).toContain('child process wrote to a closed stream');
    });

    it('does not duplicate stderr into the message when it merely repeats text already recovered from stdout', async () => {
      queueFailingCallWithStdout(
        resultLine({ is_error: true, result: 'Not logged in · Please run /login' }),
        'Not logged in · Please run /login',
        1
      );

      const error = await rejectionOf(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
      );
      const occurrences = error.message.split('Not logged in · Please run /login').length - 1;
      expect(occurrences).toBe(1);
    });
  });

  // THE MUTATION TARGET for the discarded-signal fix. Before it, `close`'s
  // second argument was never read and `SpawnResult` had no `signal`
  // field at all — so a SIGKILL-terminated run and a bare `exitCode: null`
  // carrying no signal were reported IDENTICALLY, both as "exited with
  // code null". This pins that the two are now told apart.
  /** The error a call rejected with — restructured to avoid casting across
   * the `ChatReply | Error` union `.catch()`'s callback return type
   * produces (that cast is what typecheck rejected: `error: Error`
   * annotated against a `.catch()` chain that resolves to the wider
   * union). Awaiting inside a try/catch instead means `error` is typed
   * from the `catch` clause itself, not asserted past the outer union.
   * Throws if the call resolves rather than rejects, so a regression that
   * stops throwing fails this test rather than reading `error` as
   * `undefined`. */
  async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
    try {
      await promise;
    } catch (e) {
      return e as Error;
    }
    throw new Error('expected the call to reject, and it resolved');
  }

  // THE DETERMINISTIC EPIPE REGRESSION TEST (#289). A review found the
  // real-subprocess version (chat.epipe.test.ts) non-deterministic across
  // environments — on at least one real CI container, the identical
  // >128KB-write-to-an-early-exiting-process scenario never raised EPIPE
  // at all, so that test could not tell the fixed code from the broken
  // code there. THIS is the primary regression proof instead: `stdin` is
  // a real EventEmitter (unlike fakeChild()'s plain write()/end() stub),
  // so this exercises Node's own, environment-independent rule that
  // emitting 'error' with zero listeners throws synchronously — the
  // exact mechanism this fix closes — without depending on the OS
  // actually hitting a pipe-buffer limit.
  describe('stdin EPIPE when the process exits before reading it (#289, deterministic)', () => {
    function fakeChildWithStdinEmitter() {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        stdin: EventEmitter & { write: (s: string) => void; end: () => void };
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      const stdin = new EventEmitter() as EventEmitter & {
        write: (s: string) => void;
        end: () => void;
      };
      // Scheduled on the next tick, AFTER runClaudeCli has synchronously
      // registered its own stdin 'error' listener (if the fix under test
      // is present) — mirroring a real `claude` that has already exited,
      // closing its end of the pipe, before this write ever reaches it.
      stdin.write = () => {
        queueMicrotask(() => {
          stdin.emit(
            'error',
            Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' })
          );
        });
      };
      stdin.end = () => {
        queueMicrotask(() => child.emit('close', 1, null));
      };
      child.stdin = stdin;
      return child;
    }

    it('rejects with the early-exit failure (exit code + stderr), and raises no uncaught exception, when the stdin write raises EPIPE', async () => {
      const child = fakeChildWithStdinEmitter();
      mockSpawn.mockImplementationOnce(() => {
        queueMicrotask(() => {
          child.stderr.emit('data', Buffer.from('stub: simulated early exit before reading stdin'));
        });
        return child;
      });

      const uncaught: unknown[] = [];
      const onUncaught = (err: unknown) => uncaught.push(err);
      process.on('uncaughtException', onUncaught);
      try {
        await expect(
          chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
        ).rejects.toThrow(/exited with code 1.*simulated early exit before reading stdin/s);
      } finally {
        process.off('uncaughtException', onUncaught);
      }
      // The mutation this guards against: delete the production
      // `child.stdin.on('error', () => {})` handler and this fails here —
      // Node's EventEmitter throws synchronously for an 'error' event
      // with zero listeners, which this captures regardless of whether
      // the rejection above also happened to come out right.
      expect(uncaught).toEqual([]);
    });
  });

  describe('exit signal', () => {
    it('reports a signal-terminated close distinguishably from a null exit carrying no signal', async () => {
      queueClosingWith(null, 'SIGKILL');
      await expect(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
      ).rejects.toThrow(/killed by signal SIGKILL/);

      queueClosingWith(null, null);
      const error = await rejectionOf(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
      );
      expect(error.message).toContain('exited with code null');
      expect(error.message).not.toMatch(/signal/i);
    });

    it('does not mention a signal when the process exited normally with a non-zero code', async () => {
      queueFailingCall('boom', 1);
      const error = await rejectionOf(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
      );
      expect(error.message).toContain('exited with code 1');
      expect(error.message).not.toMatch(/signal/i);
    });
  });

  it('throws, naming the spawn failure, when claude cannot be run at all (e.g. ENOENT)', async () => {
    queueErroringCall(new Error('spawn claude ENOENT'));

    await expect(
      chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
    ).rejects.toThrow(/could not run the claude CLI.*ENOENT/);
  });

  describe('system prompt file', () => {
    const TURNS = [{ role: 'user' as const, content: 'q' }];
    /** Any budget will do: the clock is faked and advanced by exactly this. */
    const IDLE_MS = 1000;
    const ABORT_REASON = new Error('stopped by the caller');
    let realRm: typeof rm;
    let realWriteFile: typeof writeFile;
    let emptyTmpdir: string | undefined;

    beforeAll(async () => {
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      realRm = actual.rm;
      realWriteFile = actual.writeFile;
    });

    afterEach(() => {
      vi.mocked(rm).mockReset();
      vi.mocked(writeFile).mockReset();
      vi.unstubAllEnvs();
      vi.useRealTimers();
      vi.restoreAllMocks();
      if (emptyTmpdir) rmSync(emptyTmpdir, { recursive: true, force: true });
      emptyTmpdir = undefined;
    });

    /** Point `TMPDIR` at a new empty directory, so whatever a call leaves
     * behind can be listed. */
    function useEmptyTmpdir() {
      emptyTmpdir = mkdtempSync(join(tmpdir(), 'claude-cli-chat-test-'));
      vi.stubEnv('TMPDIR', emptyTmpdir);
      return emptyTmpdir;
    }

    function answer(child: FakeClaudeChild) {
      child.stdout.emit('data', Buffer.from(streamOutput({ result: 'ok' })));
      child.emit('close', 0, null);
    }

    /** A call whose command is running, with the `--version` spawn that
     * follows an answer already queued. */
    async function startCall(systemPrompt = 'sys') {
      const running = queueRunningChild();
      queueCall(DEFAULT_VERSION_OUTPUT);
      const controller = new AbortController();
      const outcome: Promise<unknown> = chat({
        systemPrompt,
        turns: TURNS,
        abortSignal: controller.signal,
        idleTimeoutMs: IDLE_MS,
      }).then(
        (reply) => reply.content,
        (err: unknown) => err
      );
      const atSpawn = await running.spawned;
      return { child: running.child, controller, outcome, atSpawn };
    }

    type Ending = (child: FakeClaudeChild, controller: AbortController) => unknown;
    const answers: Ending = (child) => answer(child);
    const exitsNonZero: Ending = (child) => child.emit('close', 1, null);
    const failsToSpawn: Ending = (child) => child.emit('error', new Error('spawn claude ENOENT'));
    const idleTimeoutKills: Ending = () => vi.advanceTimersByTime(IDLE_MS);
    const abortKills: Ending = (_child, controller) => controller.abort(ABORT_REASON);
    /** The `close` a killed command sends, in the same turn as the kill so it
     * has arrived before the rejected call resumes. */
    const thenExits =
      (kill: Ending): Ending =>
      (child, controller) => {
        kill(child, controller);
        child.emit('close', null, 'SIGTERM');
      };
    const goesSilent = thenExits(idleTimeoutKills);
    const isAborted = thenExits(abortKills);

    it("puts no part of the system prompt's text in argv", async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok' }));

      await chat({ systemPrompt: 'first line\nsecond line', turns: TURNS });

      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args.filter((arg) => /first line|second line/.test(arg))).toEqual([]);
    });

    it('hands a 2 MiB system prompt to the command byte for byte', async () => {
      // Above both the macOS 1 MiB total and the Linux 128 KiB per-argument
      // limit, so a prompt this size could not have gone in argv. A smaller
      // one would not show the limit is gone.
      const TWO_MIB = 2 * 1024 * 1024;
      const unit = 'é€😀x';
      const prompt = unit.repeat(Math.ceil(TWO_MIB / Buffer.byteLength(unit)));

      const { child, outcome, atSpawn } = await startCall(prompt);
      answer(child);
      await outcome;

      expect({ length: atSpawn.text.length, same: atSpawn.text === prompt }).toEqual({
        length: prompt.length,
        same: true,
      });
    });

    it('keeps the directory 0700 and the file 0600 while the command runs', async () => {
      const { child, outcome, atSpawn } = await startCall();
      answer(child);
      await outcome;

      expect({ dirMode: atSpawn.dirMode, fileMode: atSpawn.fileMode }).toEqual({
        dirMode: 0o700,
        fileMode: 0o600,
      });
    });

    it.each<[string, Ending]>([
      ['gone when the command answers', answers],
      ['gone when the command exits non-zero', exitsNonZero],
      ['gone when the idle timeout fires', goesSilent],
      ['gone when the command fails to spawn', failsToSpawn],
      ['gone when the caller aborts', isAborted],
    ])('removes the system prompt directory after the call ends — %s', async (_name, end) => {
      vi.useFakeTimers();
      const { child, controller, outcome, atSpawn } = await startCall();

      await end(child, controller);
      await outcome;

      expect(existsSync(atSpawn.dir)).toBe(false);
    });

    it.each<[string, Ending]>([
      ['still there after an idle timeout', idleTimeoutKills],
      ['still there after an abort', abortKills],
    ])(
      'keeps the system prompt file while the killed command has not exited — %s',
      async (_name, kill) => {
        vi.useFakeTimers();
        const { child, controller, outcome, atSpawn } = await startCall();

        await kill(child, controller);
        await outcome;
        const stillThere = existsSync(atSpawn.path);
        child.emit('close', null, 'SIGTERM');

        expect(stillThere).toBe(true);
      }
    );

    it('keeps the system prompt file when a started command reports an error before it exits', async () => {
      const { child, outcome, atSpawn } = await startCall();
      child.pid = 4242;

      child.emit('error', new Error('kill EPERM'));
      await outcome;
      const stillThere = existsSync(atSpawn.path);
      child.emit('close', null, 'SIGTERM');

      expect(stillThere).toBe(true);
    });

    it('removes the system prompt directory when spawn itself throws', async () => {
      const parent = useEmptyTmpdir();
      mockSpawn.mockImplementationOnce(() => {
        throw new Error('spawn E2BIG');
      });

      await rejectionOf(chat({ systemPrompt: 'sys', turns: TURNS }));

      expect(readdirSync(parent)).toEqual([]);
    });

    it('removes the system prompt directory when the caller aborts while the file is being written', async () => {
      const parent = useEmptyTmpdir();
      const controller = new AbortController();
      vi.mocked(writeFile).mockImplementation(async (path, data, options) => {
        controller.abort(ABORT_REASON);
        return realWriteFile(path, data, options);
      });

      await rejectionOf(
        chat({ systemPrompt: 'sys', turns: TURNS, abortSignal: controller.signal })
      );

      expect(readdirSync(parent)).toEqual([]);
    });

    it('leaves no directory when the system prompt file cannot be written', async () => {
      const parent = useEmptyTmpdir();
      vi.mocked(writeFile).mockImplementation(async (path, data, options) => {
        if (String(path).includes('claude-cli-system-prompt-')) {
          throw new Error('ENOSPC: no space left on device');
        }
        return realWriteFile(path, data, options);
      });

      await rejectionOf(chat({ systemPrompt: 'sys', turns: TURNS }));

      expect(readdirSync(parent)).toEqual([]);
    });

    /** Make removing a system prompt's directory fail; every other `rm` runs. */
    function refuseRemoval() {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(rm).mockImplementation(async (path, options) => {
        if (String(path).includes('claude-cli-system-prompt-')) {
          throw new Error('EPERM: operation not permitted');
        }
        return realRm(path, options);
      });
    }

    it.each<[string, Ending, unknown]>([
      [
        'an idle timeout rejects with its code',
        goesSilent,
        expect.objectContaining({ code: CLAUDE_CLI_IDLE_TIMEOUT_CODE }),
      ],
      ["an abort rejects with the caller's reason", isAborted, ABORT_REASON],
      ['an answer resolves with the reply text', answers, 'ok'],
    ])(
      "keeps the call's own outcome when the directory cannot be removed — %s",
      async (_name, end, expected) => {
        refuseRemoval();
        vi.useFakeTimers();
        const { child, controller, outcome, atSpawn } = await startCall();

        await end(child, controller);
        const result = await outcome;
        rmSync(atSpawn.dir, { recursive: true, force: true });

        expect(result).toEqual(expected);
      }
    );

    it('warns naming the directory when it cannot be removed after a call', async () => {
      refuseRemoval();
      const { child, outcome, atSpawn } = await startCall();

      answer(child);
      await outcome;
      rmSync(atSpawn.dir, { recursive: true, force: true });

      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(atSpawn.dir));
    });

    /** The rejection of a call made while the temporary directory does not
     * exist, so the file cannot be written. */
    function callWithoutTmpdir(systemPrompt = 'sys') {
      vi.stubEnv('TMPDIR', join(tmpdir(), `claude-cli-no-such-dir-${Date.now()}`, 'tmp'));
      return rejectionOf(chat({ systemPrompt, turns: TURNS }));
    }

    it('fails with "could not run the claude CLI — could not write the system prompt file" when the file cannot be written', async () => {
      const error = await callWithoutTmpdir();

      expect(error.message).toMatch(
        /^claudeCli\.chat\(\): could not run the claude CLI — could not write the system prompt file under /
      );
    });

    it('keeps the fs error as the cause when the system prompt file cannot be written', async () => {
      const error = await callWithoutTmpdir();

      expect(error.cause).toMatchObject({ code: 'ENOENT' });
    });

    it('holds no part of the prompt in the write-failure message', async () => {
      const error = await callWithoutTmpdir('PROMPT-TEXT-THAT-MUST-STAY-OUT');

      expect(error.message).not.toContain('PROMPT-TEXT-THAT-MUST-STAY-OUT');
    });

    it('starts no command when the system prompt file cannot be written', async () => {
      await callWithoutTmpdir();

      expect(mockSpawn).not.toHaveBeenCalled();
    });
  });

  it('throws when no turns are supplied', async () => {
    await expect(chat({ systemPrompt: 'sys', turns: [] })).rejects.toThrow(/at least one turn/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('refuses a supplied apiKey rather than silently ignoring it', async () => {
    await expect(
      chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }], apiKey: 'sk-byok' })
    ).rejects.toThrow(/does not accept apiKey/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('refuses a turn carrying a tool_use content block rather than silently dropping it', async () => {
    await expect(
      chat({
        systemPrompt: 'sys',
        turns: [
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: '1', name: 'x', input: {} }],
          },
        ],
      })
    ).rejects.toThrow(/tool_use.*not supported/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  // ── abortSignal ───────────────────────────────────────────────────────
  // Every other chat() in this package (anthropic, google, openai, the
  // OpenAI-compatible factory, deepseek) calls throwIfAborted(options
  // .abortSignal) at entry, honouring the shared ChatOptions.abortSignal
  // contract (see index.ts's own doc comment — aborting on an exceeded
  // budget is its canonical use case). This adapter previously never
  // referenced options.abortSignal at all: an abort mid-call did nothing
  // and the spawned `claude` process ran to completion regardless. Both
  // halves of the fix are covered below — the entry check, AND the
  // wiring that actually terminates a still-running child.

  describe('abortSignal', () => {
    it('throws the signal reason before spawning, when the signal is already aborted at entry', async () => {
      const controller = new AbortController();
      controller.abort(new Error('budget exceeded'));

      await expect(
        chat({
          systemPrompt: 'sys',
          turns: [{ role: 'user', content: 'q' }],
          abortSignal: controller.signal,
        })
      ).rejects.toThrow('budget exceeded');
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('kills the spawned child and rejects with the signal reason when aborted while claude is still running', async () => {
      // Never emits 'close' or 'error': the abort arrives while the call has
      // NOT naturally finished. If the wiring under test were missing, this
      // would hang rather than resolve.
      const { child, spawned } = queueRunningChild();

      const controller = new AbortController();
      const chatPromise = chat({
        systemPrompt: 'sys',
        turns: [{ role: 'user', content: 'q' }],
        abortSignal: controller.signal,
      });
      await spawned;
      controller.abort(new Error('aborted mid-call'));

      await expect(chatPromise).rejects.toThrow('aborted mid-call');
      expect(child.kill).toHaveBeenCalledTimes(1);
    });

    // AIGENCY-RUNTIME-205 audit item 2: a real race, now that runClaudeCli
    // carries its own idle timeout alongside abortSignal — the two must
    // never both fire for the same call.
    it('an abort that lands while the idle timer is still pending settles exactly once (the abort), kills the child exactly once, and leaves no stray idle-timeout firing later', async () => {
      vi.useFakeTimers();
      // Never emits any stdout/stderr/close — the idle timer is the only
      // thing racing the abort here.
      const { child, spawned } = queueRunningChild();

      const controller = new AbortController();
      const chatPromise = chat({
        systemPrompt: 'sys',
        turns: [{ role: 'user', content: 'q' }],
        abortSignal: controller.signal,
        idleTimeoutMs: 1000,
      });

      // Advance to short of the idle budget, THEN abort — the idle timer
      // is still genuinely pending when the abort arrives, not already
      // fired.
      await spawned;
      await vi.advanceTimersByTimeAsync(900);
      controller.abort(new Error('budget exceeded'));

      await expect(chatPromise).rejects.toThrow('budget exceeded');
      // Exactly the abort path's own child.kill() — no arguments, unlike
      // the idle timeout's child.kill('SIGTERM').
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(child.kill).toHaveBeenCalledWith();

      // Advance well past the idle budget this call set. If onAbort had
      // not cleared the idle timer, onIdleTimeout would fire here — a
      // second child.kill() call and a second (silently dropped)
      // rejection on an already-settled promise. Neither happens.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(child.kill).toHaveBeenCalledTimes(1);

      vi.useRealTimers();
    });
  });

  // ── The real, observed terminal result event ────────────────────────────
  // Everything in this block is against the actual payload the operator
  // relayed from real invocations — see index.ts's file header for the
  // full reasoning behind each decision.

  describe('the real stream-json terminal result event', () => {
    it('maps stop_reason from the payload to ChatReply.stopReason', async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok', stop_reason: 'max_tokens' }));

      const result = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      expect(result.stopReason).toBe('max_tokens');
    });

    it('defaults stopReason to end_turn when the payload carries no stop_reason', async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok' }));

      const result = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      expect(result.stopReason).toBe('end_turn');
    });

    it('refuses even on a zero exit code when the payload itself reports is_error: true', async () => {
      queueCall(
        streamOutput({
          is_error: true,
          subtype: 'error_max_turns',
          result: 'ran out of turns',
        })
      );

      await expect(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
      ).rejects.toThrow(/is_error: true \(subtype=error_max_turns\).*ran out of turns/);

      // The exit code was never in question here — the call succeeded at
      // the process level (queueCall, not queueFailingCall) and refused
      // purely because of the payload's own is_error field.
      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });

    it('reads only is_error, never subtype, as the failure signal — a real envelope carried subtype:"success" alongside is_error:true', async () => {
      queueCall(
        streamOutput({
          is_error: true,
          subtype: 'success',
          result: 'Failed to authenticate: OAuth session expired and could not be refreshed',
        })
      );

      await expect(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
      ).rejects.toThrow(/is_error: true \(subtype=success\).*Failed to authenticate/);
    });

    it('reports the model matching the top-level usage figures when modelUsage lists more than one, and warns about the rest rather than silently dropping them', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockSuccessfulCall(
        streamOutput({
          result: 'VERDICT: approved',
          usage: { input_tokens: 281, output_tokens: 10 },
          modelUsage: {
            'claude-haiku-4-5-20251001': {
              inputTokens: 896,
              outputTokens: 11,
              costUSD: 0.000951,
              canonicalModel: 'claude-haiku-4-5',
            },
            'claude-opus-5[1m]': {
              inputTokens: 281,
              outputTokens: 10,
              costUSD: 0.001655,
              canonicalModel: 'claude-opus-5',
            },
          },
        })
      );

      const result = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      // The opus entry matches the top-level usage figures (281 in / 10
      // out) — that's the model that produced the visible reply.
      expect(result.usage.model).toBe('claude-opus-5');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('invoked more than one model'));
      // The haiku call is NOT silently discarded — it's named in the warning.
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('claude-haiku-4-5'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('claude-opus-5'));
      warn.mockRestore();
    });

    it('does not warn about multiple models when modelUsage names only one', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockSuccessfulCall(
        streamOutput({
          result: 'ok',
          usage: { input_tokens: 10, output_tokens: 5 },
          modelUsage: {
            'claude-opus-5[1m]': {
              inputTokens: 10,
              outputTokens: 5,
              costUSD: 0.0001,
              canonicalModel: 'claude-opus-5',
            },
          },
        })
      );

      const result = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      expect(result.usage.model).toBe('claude-opus-5');
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('invoked more than one model'));
      warn.mockRestore();
    });

    it('reports model "unknown" when the payload carries no modelUsage at all', async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok' }));

      const result = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      expect(result.usage.model).toBe('unknown');
    });
  });

  // ── THE TOOL-SAFETY VERIFICATION ─────────────────────────────────────
  // The mechanism that replaces "trust --disallowedTools '*' by
  // construction" — the exact class of trust that let --tools "" ship
  // silently broken for three minor versions. See index.ts's file
  // header's TOOL-SAFETY VERIFICATION paragraph.

  describe('tool-safety verification against the init event', () => {
    it('succeeds normally when the init event reports an empty tools array', async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok' }, []));

      const result = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      expect(result.content).toBe('ok');
    });

    it('refuses when the init event reports built-in tools reachable — the exact defect --tools "" had', async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok' }, ['Read', 'Edit', 'Bash']));

      await expect(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
      ).rejects.toThrow(/expected zero built-in tools reachable.*Read, Edit, Bash/);
      // Refused before any spend accounting happened on this call's own
      // usage — no onUsage-worthy content should ever be trusted.
    });

    it('refuses when no init event is present at all, rather than silently proceeding unverified', async () => {
      // A terminal result event with no preceding init line — a shape
      // this adapter cannot verify the tool-safety property against.
      mockSuccessfulCall(resultLine({ result: 'ok' }));

      await expect(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] })
      ).rejects.toThrow(/could not verify the promised zero-built-in-tools property/);
    });

    it('does not fire onUsage when the tool-safety check refuses the call', async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok' }, ['Bash']));
      const onUsage = vi.fn<(u: TokenUsage) => Promise<void>>(async () => {});

      await expect(
        chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }], onUsage })
      ).rejects.toThrow();

      expect(onUsage).not.toHaveBeenCalled();
    });
  });

  // ── substrateVersion ────────────────────────────────────────────
  // The confirmed real payload never carries a version field (see index.ts's
  // file header) — this memoized `claude --version` spawn is the only
  // source of substrateVersion, not a fallback for a payload path that
  // turned out not to exist.

  describe('substrateVersion', () => {
    it('spawns "claude --version" exactly once per process and caches the result', async () => {
      mockSuccessfulCall(streamOutput({ result: 'first' }), {
        versionOutput: '2.1.243 (Claude Code)',
      });
      const first = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q1' }] });
      expect(mockSpawn).toHaveBeenCalledTimes(2);
      const versionCall = mockSpawn.mock.calls[1];
      expect(versionCall[1]).toEqual(['--version']);

      // Second call: only the main call is queued — the version is already
      // cached from the first call, so no second "claude --version" spawn
      // should happen. If the adapter re-spawned it anyway, this call
      // would have nothing queued to answer it and would hang, failing the
      // test on timeout rather than a wrong assertion — the single queued
      // call below IS that missing-mock canary.
      queueCall(streamOutput({ result: 'second' }));
      const second = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q2' }] });

      expect(mockSpawn).toHaveBeenCalledTimes(3); // 2 from the first call + 1 main-only from the second
      expect(first.usage.substrateVersion).toBe('2.1.243 (Claude Code)');
      expect(second.usage.substrateVersion).toBe('2.1.243 (Claude Code)');
    });

    it('reports substrateVersion as undefined, without throwing, when the version fallback spawn fails', async () => {
      queueCall(streamOutput({ result: 'ok' }));
      queueErroringCall(new Error('spawn claude ENOENT'));

      const result = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      expect(result.usage.substrateVersion).toBeUndefined();
      expect(result.content).toBe('ok'); // the main call still succeeded and parsed normally
    });

    it('reports substrateVersion as undefined when "claude --version" exits non-zero', async () => {
      queueCall(streamOutput({ result: 'ok' }));
      queueFailingCall('unknown flag', 2);

      const result = await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      expect(result.usage.substrateVersion).toBeUndefined();
    });

    it('is included on the model span emitted to the registered sink', async () => {
      mockSuccessfulCall(streamOutput({ result: 'ok' }), {
        versionOutput: '2.1.243 (Claude Code)',
      });
      const spans: ModelSpan[] = [];
      setModelSpanSink((s) => spans.push(s));

      await chat({ systemPrompt: 'sys', turns: [{ role: 'user', content: 'q' }] });

      expect(spans[0]).toMatchObject({ substrateVersion: '2.1.243 (Claude Code)' });
    });
  });
});
