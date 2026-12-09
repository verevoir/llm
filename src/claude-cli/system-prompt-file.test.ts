import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real file system, with the two calls a test needs to fail made
// replaceable.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm), writeFile: vi.fn(actual.writeFile) };
});

import { removeSystemPromptFile, writeSystemPromptFile } from './system-prompt-file.js';

describe('the system prompt file', () => {
  /** Stands in for the OS temporary directory, empty at the start of each test. */
  let parent: string;

  beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), 'system-prompt-file-test-'));
    vi.stubEnv('TMPDIR', parent);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(rm).mockReset();
    vi.mocked(writeFile).mockReset();
    vi.restoreAllMocks();
    rmSync(parent, { recursive: true, force: true });
  });

  it('makes a fresh directory for each call', async () => {
    const first = await writeSystemPromptFile('a');
    const second = await writeSystemPromptFile('a');

    expect(dirname(first.path)).not.toBe(dirname(second.path));
  });

  it('removes the directory and the file on remove()', async () => {
    const file = await writeSystemPromptFile('a');

    await file.remove();

    expect(readdirSync(parent)).toEqual([]);
  });

  it('resolves a second remove() without error', async () => {
    const file = await writeSystemPromptFile('a');
    await file.remove();

    await expect(file.remove()).resolves.toBeUndefined();
  });

  it('leaves no directory when the file cannot be written', async () => {
    vi.mocked(writeFile).mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));

    await writeSystemPromptFile('a').catch(() => {});

    expect(readdirSync(parent)).toEqual([]);
  });

  it("rethrows the write's own error unchanged", async () => {
    const failure = new Error('ENOSPC: no space left on device');
    vi.mocked(writeFile).mockRejectedValueOnce(failure);

    await expect(writeSystemPromptFile('a')).rejects.toBe(failure);
  });

  describe('when the removal fails', () => {
    const PROMPT = 'PROMPT-TEXT-THAT-MUST-STAY-OUT-OF-THE-WARNING';

    async function removeRefused() {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const file = await writeSystemPromptFile(PROMPT);
      vi.mocked(rm).mockRejectedValueOnce(new Error('EPERM: operation not permitted'));
      const outcome = removeSystemPromptFile(file, 'the-scope');
      await outcome.catch(() => {});
      return { warn, outcome, dir: dirname(file.path) };
    }

    it('removeSystemPromptFile resolves', async () => {
      const { outcome } = await removeRefused();

      await expect(outcome).resolves.toBeUndefined();
    });

    it('removeSystemPromptFile warns once, naming the scope and the directory', async () => {
      const { warn, dir } = await removeRefused();

      expect(warn.mock.calls).toEqual([
        [
          expect.stringContaining(
            `the-scope: could not remove the system prompt's temporary directory ${dir} — `
          ),
        ],
      ]);
    });

    it("removeSystemPromptFile's warning holds no part of the prompt", async () => {
      const { warn } = await removeRefused();

      expect(String(warn.mock.calls[0][0])).not.toContain(PROMPT);
    });
  });
});
