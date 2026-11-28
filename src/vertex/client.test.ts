/**
 * The Vertex route with ANTHROPIC_VERTEX_BASE_URL and
 * ANTHROPIC_VERTEX_ACCESS_TOKEN set, through the real `AnthropicVertex` and a
 * fake `fetch`. Google Cloud's credential lookup starts in `GoogleAuth`'s
 * `getClient`, which the Vertex SDK calls as it is constructed when it is given
 * no `authClient` (`this._authClientPromise = this._auth.getClient();`). The
 * spy is set on the `GoogleAuth` the SDK itself loads: `google-auth-library` is
 * resolved from the SDK's own location, and one test shows the spy is called
 * on the path with no fixed token, so it watches the class the SDK constructs.
 */

import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import type { GoogleAuth as GoogleAuthClass } from 'google-auth-library';
import { chat } from './index.js';
import { resetClientForTests } from './client.js';
import { setModelSpanSink, type ModelSpan } from '../index.js';
import { fetchMock, isolateEnv, json } from '../test-support/fetch-driver.js';

const sdkEntry = createRequire(import.meta.url).resolve('@anthropic-ai/vertex-sdk');
const { GoogleAuth } = createRequire(sdkEntry)('google-auth-library') as {
  GoogleAuth: typeof GoogleAuthClass;
};

const SENTINEL = 'sentinel-token-3f9c1a7e';
const CLOUD_TOKEN = 'cloud-token-from-the-credentials-flow';
const ADDRESS = 'http://stand-in.local:8080/v1';
const REQUEST_URL = `${ADDRESS}/projects/proj/locations/region/publishers/anthropic/models/claude-test:streamRawPredict`;

const BASE = {
  systemPrompt: 'sys',
  turns: [{ role: 'user' as const, content: 'hello' }],
  model: 'claude-test',
};

/** The name of a header some auth scheme carries a credential in. */
const AUTH_HEADER = /auth|api-key|token|cookie|credential/i;

isolateEnv([
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'CLOUD_ML_REGION',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_VERTEX_ACCESS_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
]);

const exporter = new InMemorySpanExporter();
const tracerProvider = new BasicTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
beforeAll(() => {
  vi.stubGlobal('fetch', fetchMock);
  trace.setGlobalTracerProvider(tracerProvider);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  trace.disable();
  await tracerProvider.shutdown();
});

let credentialLookup: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchMock.mockReset();
  exporter.reset();
  resetClientForTests();
  credentialLookup = vi.spyOn(GoogleAuth.prototype, 'getClient').mockImplementation(
    async () =>
      ({
        getRequestHeaders: async () => new Headers({ authorization: `Bearer ${CLOUD_TOKEN}` }),
      }) as never
  );
  Object.assign(process.env, {
    ANTHROPIC_VERTEX_PROJECT_ID: 'proj',
    CLOUD_ML_REGION: 'region',
    ANTHROPIC_VERTEX_BASE_URL: ADDRESS,
    ANTHROPIC_VERTEX_ACCESS_TOKEN: SENTINEL,
  });
});
afterEach(() => {
  setModelSpanSink(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** What one call did: how often a cloud credential was looked for, and, for
 * each request sent, its address and its headers whose names an auth scheme uses. */
async function sendOne() {
  fetchMock.mockImplementation(async () =>
    json({ type: 'error', error: { type: 'invalid_request_error', message: 'no' } }, 400)
  );
  await chat(BASE).catch(() => undefined);
  return {
    credentialLookups: credentialLookup.mock.calls.length,
    requests: fetchMock.mock.calls.map(([url, init]) => ({
      url: String(url),
      authHeaders: Object.fromEntries(
        [...new Headers(init?.headers).entries()].filter(([name]) => AUTH_HEADER.test(name))
      ),
    })),
  };
}

/** Records every log line and span from here on; `leaks` names each place a
 * value appears in: the thrown value, a log line, a model span, a span. */
function recordOutput() {
  const written: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
  }
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      written.push(args.map(String).join(' '));
    });
  }
  const modelSpans: ModelSpan[] = [];
  setModelSpanSink((span) => void modelSpans.push(span));
  return {
    leaks(value: string, err: Error & { cause?: unknown }) {
      const places: Record<string, string> = {
        thrown: [err.message, String(err), err.stack, JSON.stringify(err), String(err.cause)].join(
          '\n'
        ),
        logs: written.join('\n'),
        modelSpans: JSON.stringify(modelSpans),
        spans: JSON.stringify(
          exporter.getFinishedSpans().map((s) => [s.attributes, s.events, s.status])
        ),
      };
      return Object.keys(places).filter((place) => places[place].includes(value));
    },
  };
}

async function failure(): Promise<Error & { status?: number }> {
  vi.useFakeTimers();
  const pending = chat(BASE).then(
    () => new Error('the call succeeded'),
    (e: unknown) => e as Error
  );
  await vi.runAllTimersAsync();
  return pending;
}

describe('@verevoir/llm/vertex — a fixed token at a given address, through the real client', () => {
  it('sends one request to the given address whose only auth header is the bearer token, and looks up no cloud credential', async () => {
    expect(await sendOne()).toStrictEqual({
      credentialLookups: 0,
      requests: [{ url: REQUEST_URL, authHeaders: { authorization: `Bearer ${SENTINEL}` } }],
    });
  });

  it("with no fixed token, looks up the cloud credential once and sends Google Cloud's access token to the given address", async () => {
    delete process.env.ANTHROPIC_VERTEX_ACCESS_TOKEN;

    expect(await sendOne()).toStrictEqual({
      credentialLookups: 1,
      requests: [{ url: REQUEST_URL, authHeaders: { authorization: `Bearer ${CLOUD_TOKEN}` } }],
    });
  });

  it('a 401 at the given address ends the call with status 401 and records spans', async () => {
    recordOutput();
    fetchMock.mockImplementation(async () =>
      json({ type: 'error', error: { type: 'authentication_error', message: 'bad token' } }, 401)
    );

    const err = await failure();

    expect({
      status: err.status,
      spansRecorded: exporter.getFinishedSpans().length > 0,
    }).toStrictEqual({ status: 401, spansRecorded: true });
  });

  it('on a 401, the token appears in no thrown value, log line, model span or span', async () => {
    const output = recordOutput();
    fetchMock.mockImplementation(async () =>
      json({ type: 'error', error: { type: 'authentication_error', message: 'bad token' } }, 401)
    );

    expect(output.leaks(SENTINEL, await failure())).toStrictEqual([]);
  });

  it('refuses a token holding a newline before any request, naming the variable, and the token appears nowhere', async () => {
    process.env.ANTHROPIC_VERTEX_ACCESS_TOKEN = `${SENTINEL}\ninjected: header`;
    const output = recordOutput();

    const err = await failure();

    expect({
      message: err.message,
      requests: fetchMock.mock.calls.length,
      credentialLookups: credentialLookup.mock.calls.length,
      leaks: output.leaks(SENTINEL, err),
    }).toStrictEqual({
      message:
        'ANTHROPIC_VERTEX_ACCESS_TOKEN holds a character outside printable ASCII, which a header cannot carry.',
      requests: 0,
      credentialLookups: 0,
      leaks: [],
    });
  });
});
