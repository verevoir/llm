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
 * The same real clients give `providerRequestId`: the response's `request-id`
 * header, read from what the SDK puts on a whole reply and on a stream, and
 * the message id when the response carries no such header. An abort ends a
 * whole request in flight through the real SDK.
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
import { ATTR_VEREVOIR_PROVIDER_REQUEST_ID } from './otel.js';
import { spanExporter } from './test-support/spans.js';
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

const REPLY = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'm',
  content: [{ type: 'text', text: ANSWER }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

const answeredWhole = (headers: Record<string, string> = { 'request-id': 'req_1' }): Response =>
  json(REPLY, 200, headers);

/** {@link REPLY} as the server-sent events of a stream, with these headers. */
function answeredStreamed(headers: Record<string, string>): Response {
  const events = [
    { type: 'message_start', message: { ...REPLY, content: [], stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ANSWER } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...headers },
  });
}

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
  spanExporter.reset();
});

/** The model spans this library recorded; the SDK records spans of its own. */
const modelSpans = () =>
  spanExporter
    .getFinishedSpans()
    .filter((span) => span.instrumentationScope.name === '@verevoir/llm');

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

    it.each([
      ['whole', { 'request-id': 'req_1' }, 'req_1'],
      ['whole', {}, 'msg_1'],
      ['streamed', { 'request-id': 'req_1' }, 'req_1'],
      ['streamed', {}, 'msg_1'],
    ] as const)(
      'gives a %s reply with headers %o the providerRequestId %s, on the usage and the span',
      async (path, headers, expected) => {
        fetchMock.mockImplementation(async () =>
          path === 'whole' ? answeredWhole(headers) : answeredStreamed(headers)
        );

        const reply = await adapter.chat({ ...BASE, stream: path === 'streamed' });

        expect({
          content: reply.content,
          usage: reply.usage.providerRequestId,
          span: modelSpans().map((span) => span.attributes[ATTR_VEREVOIR_PROVIDER_REQUEST_ID]),
          streamed: bodyOf(1).stream ?? false,
        }).toEqual({
          content: ANSWER,
          usage: expected,
          span: [expected],
          streamed: path === 'streamed',
        });
      }
    );

    it("ends a whole request in flight when the caller aborts, with the signal's reason and no further request", async () => {
      neverAnswer();
      const controller = new AbortController();
      const reason = new Error('the caller gave up');
      let ended: { error: unknown } | undefined;
      void adapter.chat({ ...BASE, stream: false, abortSignal: controller.signal }).then(
        () => (ended = { error: undefined }),
        (error: unknown) => (ended = { error })
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());

      controller.abort(reason);
      await vi.advanceTimersByTimeAsync(0);
      const atAbort = { ended, requests: fetchMock.mock.calls.length };
      await vi.runAllTimersAsync();

      expect({ atAbort, requests: fetchMock.mock.calls.length }).toEqual({
        atAbort: { ended: { error: reason }, requests: 1 },
        requests: 1,
      });
    });
  }
);
