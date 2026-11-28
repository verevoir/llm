/**
 * A fake of `@anthropic-ai/vertex-sdk` for tests that mock the module:
 *
 *   vi.mock('@anthropic-ai/vertex-sdk', () => import('../test-support/anthropic-vertex-sdk.js'));
 *
 * The fake client records its constructor options in `vertexCtor` and
 * answers `messages.stream` with `vertexStream` and `messages.create` with
 * `vertexCreate`. Its `DEFAULT_TIMEOUT` is the real Anthropic SDK's, which the
 * real client inherits. Its replies are built with the builders of
 * `anthropic-sdk.ts`, as the two clients share one Messages API.
 *
 * The build leaves this directory out (`tsconfig.build.json`), so nothing here
 * is published.
 */

import { vi } from 'vitest';

export const vertexStream = vi.fn();
export const vertexCreate = vi.fn();
export const vertexCtor = vi.fn();

const realSdk = await vi.importActual<typeof import('@anthropic-ai/sdk')>('@anthropic-ai/sdk');

export class AnthropicVertex {
  static DEFAULT_TIMEOUT = realSdk.BaseAnthropic.DEFAULT_TIMEOUT;
  messages = { stream: vertexStream, create: vertexCreate };
  constructor(opts: unknown) {
    vertexCtor(opts);
  }
}
