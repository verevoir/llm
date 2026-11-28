/**
 * A fake of `/claude-cli`'s own session module for tests that mock it:
 *
 *   vi.mock('./claude-cli/session.js', () => import('./test-support/claude-session.js'));
 *
 * `createSession` hands back a session whose id is `fake-session-id`,
 * `closeSession` does nothing, and `runSessionTurn` is a `vi.fn` each test
 * scripts with the turn it resolves to. Vitest gives each test file its own
 * copy of this module.
 *
 * The build leaves this directory out (`tsconfig.build.json`), so nothing here
 * is published.
 */

import { vi } from 'vitest';

export const runSessionTurn = vi.fn();

export const createSession = () => ({ id: 'fake-session-id' });

export const closeSession = async () => {};
