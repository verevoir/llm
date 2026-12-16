/**
 * @verevoir/llm/claude-cli — the installed `claude` command's version,
 * memoized for the process's lifetime.
 *
 * There is NO version field anywhere in the command's real payload, so a
 * `claude --version` run is the only source of `substrateVersion` (index.ts)
 * and of the version a held session's tool-set mismatch error names
 * (session.ts). The cache lives in its own module because both import it.
 * It spawns nothing itself: index.ts registers the probe, built on its own
 * `runClaudeCli`, so `chat()` and a held-session refusal read the one cached
 * result of the one spawn path, and a reader that imported index.ts here would make index.ts → session.ts →
 * index.ts a loop.
 */

type VersionProbe = () => Promise<string | undefined>;

let registeredProbe: VersionProbe | null = null;
let cachedCliVersionPromise: Promise<string | undefined> | null = null;

/** Registers the function that runs `claude --version`. Called once by
 * index.ts at module load.
 *
 * ACCEPTED RISK: the probe runs without the isolation flags, with
 * CLAUDE_CONFIG_DIR passed like every spawn. Its argv is only `--version`, so
 * no model call, tool or MCP server starts; NOT established is whether
 * `--version` reads the config dir's settings.json (the same UNVERIFIED hooks
 * question as CHANGELOG 0.36.0's SECURITY entry). A held-session refusal can
 * start this probe too, not only `chat()`. */
export function registerVersionProbe(probe: VersionProbe): void {
  registeredProbe = probe;
}

/** `claude --version`'s stdout is expected to read like `2.1.243 (Claude
 * Code)` — recorded verbatim, trimmed, rather than parsed into parts. Parsing
 * out just the number would assume a stable format this adapter has not
 * independently confirmed; the whole string is unambiguous and just as
 * usable for attribution. */
export function parseVersionOutput(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Resolve the installed `claude` CLI's version by running `claude --version`
 * once and caching the result for every subsequent call in this process. A
 * failure (spawn error, non-zero exit, empty output, timeout) caches as
 * `undefined` rather than retrying — the version cannot change mid-run, so a
 * failed lookup is as stable a fact as a successful one, and retrying it on
 * every call would reintroduce the extra spawn this exists to avoid.
 *
 * With no probe registered (session.ts imported without index.ts, which the
 * package's exports do not allow) it resolves `undefined` and caches nothing,
 * so a probe registered later is still used.
 */
export function resolveCliVersion(): Promise<string | undefined> {
  if (!registeredProbe) return Promise.resolve(undefined);
  if (!cachedCliVersionPromise) {
    cachedCliVersionPromise = registeredProbe().catch(() => undefined);
  }
  return cachedCliVersionPromise;
}

/**
 * Test-only: clears the process-wide version cache so tests can observe
 * `resolveCliVersion()`'s spawn-and-cache behaviour in isolation rather
 * than inheriting a value memoized by an earlier test in the same run.
 * Never called from production code — the whole point of the cache is
 * that a real process only needs the version resolved once.
 */
export function resetClaudeCliVersionCacheForTests(): void {
  cachedCliVersionPromise = null;
}
