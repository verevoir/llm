/**
 * The private temporary file that carries a system prompt to `claude`
 * (`--system-prompt-file`). Shared by the single-call path (index.ts) and the
 * held session (session.ts).
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** A written system prompt: where it is, and how to remove it with its
 * directory. `remove()` rejects on failure, so code removing the file after a
 * call or session uses {@link removeSystemPromptFile}: a failed removal must
 * not replace the outcome. */
export interface SystemPromptFile {
  readonly path: string;
  remove(): Promise<void>;
}

/**
 * Write `text` as UTF-8 into a directory made for it alone under
 * `os.tmpdir()`.
 *
 * A file rather than an argument because a command line has a size limit: on
 * macOS the arguments and the environment together may not pass 1 MiB, and on
 * Linux one argument may not pass 128 KiB. Past it the spawn fails with
 * E2BIG. The file and its directory are owner-only because the prompt may be
 * private.
 *
 * A failed write removes the directory and rethrows the file system's own
 * error.
 */
export async function writeSystemPromptFile(text: string): Promise<SystemPromptFile> {
  const dir = await mkdtemp(join(tmpdir(), 'claude-cli-system-prompt-'));
  const file: SystemPromptFile = {
    path: join(dir, 'system-prompt.txt'),
    remove: () => rm(dir, { recursive: true, force: true }),
  };
  try {
    // `wx` refuses a file or symlink already at the path, rather than writing
    // the prompt through it.
    await writeFile(file.path, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch (err) {
    await removeSystemPromptFile(file, 'claude-cli');
    throw err;
  }
  return file;
}

/**
 * Remove a system prompt's file and directory without ever rejecting: a
 * failed removal must not replace the outcome of the call it follows. It is
 * warned about instead, naming the directory and never the prompt.
 */
export async function removeSystemPromptFile(file: SystemPromptFile, scope: string): Promise<void> {
  try {
    await file.remove();
  } catch (err) {
    console.warn(
      `${scope}: could not remove the system prompt's temporary directory ${dirname(file.path)} — ` +
        `${err instanceof Error ? err.message : String(err)}; it holds the system prompt in plain ` +
        'text, so delete it by hand.'
    );
  }
}
