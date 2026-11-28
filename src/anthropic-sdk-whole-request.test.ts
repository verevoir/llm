/**
 * A whole request (`stream: false`) on `/anthropic` and `/vertex`, sent
 * through the real SDK clients (the real `Anthropic`, and the real
 * `AnthropicVertex`) over the fake `fetch` of the single-retry suites, which
 * counts the requests that reach it. The adapters' other tests replace the
 * SDK's `messages.create`, and so cannot see what the SDK does beneath it.
 *
 * The SDK's `messages.create` refuses, before sending anything, an unstreamed
 * request whose `max_tokens` it expects to take longer than ten minutes, but
 * only when the call gives it no timeout (see `sendRequest` in
 * `./anthropic/adapter.ts`). Here a call with an output limit that large is
 * sent once and answered, and the same request made of the same real client
 * with no timeout is refused with nothing sent: the second is what makes the
 * first mean something.
 *
 * The Vertex client's credential is replaced with a fake `authClient`, and
 * nothing else, as in `./anthropic-sdk-single-retry.test.ts`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@anthropic-ai/vertex-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/vertex-sdk')>();
  type Options = ConstructorParameters<typeof actual.AnthropicVertex>[0];
  const authClient = {
    getRequestHeaders: async () => new Headers({ authorization: 'Bearer fake-token' }),
  } as unknown as NonNullable<Options>['authClient'];
  class AnthropicVertex extends actual.AnthropicVertex {
    constructor(options: Options = {}) {
      super({ ...options, authClient });
    }
  }
  return { ...actual, AnthropicVertex };
});

import Anthropic from '@anthropic-ai/sdk';
import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import * as anthropic from './anthropic/index.js';
import { models } from './anthropic/adapter.js';
import { resetClientStateForTests } from './anthropic/client.js';
import * as vertex from './vertex/index.js';
import { resetClientForTests } from './vertex/client.js';
import { TIMEOUT_RETRIES } from './retry-policy.js';
import {
  classOf,
  fetchMock,
  isolateEnv,
  json,
  neverAnswer,
  run,
  useFakeFetch,
  type Call,
} from './test-support/fetch-driver.js';

const ANSWER = 'the whole answer';

/** An output limit the SDK expects to take longer than ten minutes unstreamed:
 * it allows 128,000 tokens an hour, so ten minutes is 21,333. */
const LONG_MAX_TOKENS = 64_000;

const answeredWhole = (): Response =>
  json(
    {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'm',
      content: [{ type: 'text', text: ANSWER }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    200,
    { 'request-id': 'req_1' }
  );

const BASE = { systemPrompt: 'sys', turns: [{ role: 'user' as const, content: 'hi' }] };

const ROUTES = [
  {
    name: 'anthropic',
    env: { ANTHROPIC_API_KEY: 'environment-key' },
    adapter: anthropic,
    client: () => new Anthropic({ apiKey: 'environment-key', maxRetries: 0 }),
    defaultTimeoutMs: Anthropic.DEFAULT_TIMEOUT,
  },
  {
    name: 'vertex',
    env: { ANTHROPIC_VERTEX_PROJECT_ID: 'proj', CLOUD_ML_REGION: 'region' },
    adapter: vertex,
    client: () => new AnthropicVertex({ projectId: 'proj', region: 'region', maxRetries: 0 }),
    defaultTimeoutMs: AnthropicVertex.DEFAULT_TIMEOUT,
  },
];

useFakeFetch();
isolateEnv([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_VERTEX_ACCESS_TOKEN',
  'CLOUD_ML_REGION',
]);

beforeEach(() => {
  resetClientStateForTests();
  resetClientForTests();
});

const bodyOf = (n: number): Record<string, unknown> =>
  JSON.parse(String(fetchMock.mock.calls[n - 1][1]?.body)) as Record<string, unknown>;

describe.each(ROUTES)(
  '$name: a whole request through the real SDK client',
  ({ env, adapter, client, defaultTimeoutMs }) => {
    beforeEach(() => {
      Object.assign(process.env, env);
    });

    it(`with stream: false and maxTokens ${LONG_MAX_TOKENS}, sends one unstreamed request and returns its reply`, async () => {
      fetchMock.mockImplementation(async () => answeredWhole());
      const call: Call = async (extra) =>
        (await adapter.chat({ ...BASE, ...extra, stream: false, maxTokens: LONG_MAX_TOKENS }))
          .content;

      const { resolved, text } = await run(call, {});

      expect({
        resolved,
        text,
        requests: fetchMock.mock.calls.length,
        maxTokens: bodyOf(1).max_tokens,
        streamed: bodyOf(1).stream ?? false,
      }).toEqual({
        resolved: true,
        text: ANSWER,
        requests: 1,
        maxTokens: LONG_MAX_TOKENS,
        streamed: false,
      });
    });

    it(`the same client asked for that request unstreamed with no timeout refuses it, and sends nothing`, async () => {
      fetchMock.mockImplementation(async () => answeredWhole());

      const outcome = await (async () =>
        client().messages.create({
          model: models.reasoning,
          max_tokens: LONG_MAX_TOKENS,
          messages: [{ role: 'user', content: 'hi' }],
        }))().then(
        () => 'sent',
        (error: Error) => error.message
      );

      expect({ outcome, requests: fetchMock.mock.calls.length }).toEqual({
        outcome: expect.stringMatching(
          /^Streaming is required for operations that may take longer than 10 minutes/
        ),
        requests: 0,
      });
    });

    it.each([
      ['given wholeRequestTimeoutMs 1234', 1234, 1234],
      ['given no wholeRequestTimeoutMs', defaultTimeoutMs, undefined],
    ])(
      'a whole request never answered, %s, is abandoned by the SDK at %s ms, 1 + TIMEOUT_RETRIES times',
      async (_name, expectedMs, wholeRequestTimeoutMs) => {
        neverAnswer();
        const began = Date.now();
        const call: Call = async (extra) =>
          (await adapter.chat({ ...BASE, ...extra, stream: false, wholeRequestTimeoutMs })).content;

        const { error } = await run(call, {});

        expect({
          error: classOf(error),
          requests: fetchMock.mock.calls.length,
          elapsedMs: Date.now() - began,
        }).toEqual({
          error: 'APIConnectionTimeoutError',
          requests: 1 + TIMEOUT_RETRIES,
          elapsedMs: (1 + TIMEOUT_RETRIES) * expectedMs,
        });
      }
    );
  }
);
