import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseVersionOutput } from './version.js';

// Each case imports a fresh copy of the module, so no registered probe or
// cached version leaks between cases; nothing here imports index.ts, which is
// what registers the real probe.
describe('claude-cli version reader', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('parseVersionOutput trims the output and reads empty output as unknown', () => {
    expect([parseVersionOutput('  2.1.339 (Claude Code)\n'), parseVersionOutput(' \n')]).toEqual([
      '2.1.339 (Claude Code)',
      undefined,
    ]);
  });

  it('resolves undefined with no probe registered', async () => {
    const fresh = await import('./version.js');

    await expect(fresh.resolveCliVersion()).resolves.toBeUndefined();
  });

  it('caches nothing with no probe registered, so a probe registered later is used', async () => {
    const fresh = await import('./version.js');
    await fresh.resolveCliVersion();
    fresh.registerVersionProbe(async () => '9.9.9');

    await expect(fresh.resolveCliVersion()).resolves.toBe('9.9.9');
  });

  it('runs a registered probe once and reuses its answer', async () => {
    const fresh = await import('./version.js');
    const probe = vi.fn(async () => '1.2.3');
    fresh.registerVersionProbe(probe);

    await fresh.resolveCliVersion();
    await fresh.resolveCliVersion();

    expect(probe).toHaveBeenCalledTimes(1);
  });
});
