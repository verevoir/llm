import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import type { AnthropicTransport } from '../anthropic/adapter.js';
import { resolveBaseUrl } from '../index.js';

// Internal client module for the Vertex route: where its four settings come
// from, the SDK's default timeout, and the one kept client. Not in the package
// `exports` map, so nothing here, the test-only reset included, is public.

/** The environment variable holding the Google Cloud project id. */
const PROJECT_ENV = 'ANTHROPIC_VERTEX_PROJECT_ID';

/** The environment variable holding the Vertex AI region, e.g. `global`. */
const REGION_ENV = 'CLOUD_ML_REGION';

/** The environment variable holding the address requests go to, version
 * segment included, e.g. `https://gateway.example/v1`. The Vertex SDK's own name. */
const BASE_URL_ENV = 'ANTHROPIC_VERTEX_BASE_URL';

/** The environment variable holding a fixed bearer token. When it is set, no
 * Google Cloud credential is looked for. */
const ACCESS_TOKEN_ENV = 'ANTHROPIC_VERTEX_ACCESS_TOKEN';

/** A character outside printable ASCII: a control character (newline, NUL,
 * DEL and the rest) or any non-ASCII one. A token holding one is refused. */
const NOT_PRINTABLE_ASCII = /[^\x20-\x7e]/;

/** The SDK's default request timeout in milliseconds, the `DEFAULT_TIMEOUT`
 * the client class inherits from the Anthropic SDK's `BaseAnthropic`. */
export const SDK_DEFAULT_TIMEOUT_MS: number = AnthropicVertex.DEFAULT_TIMEOUT;

type VertexAuthClient = NonNullable<
  NonNullable<ConstructorParameters<typeof AnthropicVertex>[0]>['authClient']
>;

/**
 * The fixed token from the environment: `undefined` when the variable is not
 * set, so that Google Cloud's credentials flow runs. A value that is blank, or
 * that holds a character outside printable ASCII, is refused with a plain error
 * that names the variable and never the value.
 */
function readAccessToken(): string | undefined {
  const raw = process.env[ACCESS_TOKEN_ENV];
  if (raw === undefined) return undefined;
  const token = raw.trim();
  if (!token) {
    throw new Error(`${ACCESS_TOKEN_ENV} is set but blank: give it a token, or unset it.`);
  }
  if (NOT_PRINTABLE_ASCII.test(token)) {
    throw new Error(
      `${ACCESS_TOKEN_ENV} holds a character outside printable ASCII, which a header cannot carry.`
    );
  }
  return token;
}

/**
 * An auth client that gives every request exactly one header, the bearer
 * token. The Vertex SDK reads two things from its `authClient`:
 * `googleAuthHeaders = await authClient.getRequestHeaders();` and
 * `authClient.projectId ?? googleAuthHeaders.get('x-goog-user-project')`, which
 * it uses only when no project was given; here one always is.
 *
 * The header is built once, here, before the client: a failure to build it is
 * replaced by a plain error with no cause, so the platform's message, which
 * quotes the value, is never thrown. Each request gets a copy of that header,
 * and copying a built header cannot fail. The token is held in that header, in
 * this function's closure, and in the kept settings, which compare it; the
 * returned object holds only the function, so serialising it shows no token.
 */
function fixedTokenAuth(token: string): VertexAuthClient {
  const headers = new Headers();
  try {
    headers.set('authorization', `Bearer ${token}`);
  } catch {
    throw new Error(`${ACCESS_TOKEN_ENV} cannot be sent as a header value.`);
  }
  return {
    getRequestHeaders: async () => new Headers(headers),
  } as unknown as VertexAuthClient;
}

interface Settings {
  projectId: string;
  region: string;
  baseURL: string | undefined;
  accessToken: string | undefined;
}

// The client for the current settings, kept so the Vertex SDK's own credential
// and token cache is reused across calls. Rebuilt when any of the four
// settings changes. Private — reset only via resetClientForTests.
let kept: (Settings & { client: AnthropicVertex }) | null = null;

const sameSettings = (a: Settings, b: Settings): boolean =>
  a.projectId === b.projectId &&
  a.region === b.region &&
  a.baseURL === b.baseURL &&
  a.accessToken === b.accessToken;

/**
 * The client for a call. Refuses, before anything is built or sent, a per-call
 * API key (this route has none), a missing project or region, and a fixed token
 * that is blank or holds a character outside printable ASCII, each with a plain
 * error that names the setting and never a value. With
 * `ANTHROPIC_VERTEX_ACCESS_TOKEN` set, every request carries that token as its
 * bearer header and no Google Cloud credential is looked for; with it not set,
 * authentication is left wholly to the Vertex SDK: Google Cloud's standard
 * credentials flow, whose access token goes to whichever address the requests
 * go to. `ANTHROPIC_VERTEX_BASE_URL` is read as the library's other
 * base-address overrides are, through `resolveBaseUrl`, with no check of its form.
 */
export const resolveClient: AnthropicTransport['resolveClient'] = (perCallApiKey) => {
  if (perCallApiKey) {
    throw new Error(
      `Vertex AI takes no API key: it authenticates with Google Cloud credentials, or with ${ACCESS_TOKEN_ENV} when that is set. Remove the per-call apiKey.`
    );
  }
  const projectId = process.env[PROJECT_ENV]?.trim();
  if (!projectId) throw new Error(`No Vertex AI project: set ${PROJECT_ENV}.`);
  const region = process.env[REGION_ENV]?.trim();
  if (!region) throw new Error(`No Vertex AI region: set ${REGION_ENV}.`);
  const settings: Settings = {
    projectId,
    region,
    baseURL: resolveBaseUrl(BASE_URL_ENV),
    accessToken: readAccessToken(),
  };
  if (!kept || !sameSettings(kept, settings)) {
    const authClient = settings.accessToken ? fixedTokenAuth(settings.accessToken) : undefined;
    // maxRetries: 0 turns the SDK's own retries off: the library's retry policy,
    // applied in the shared adapter, is the only retry a request gets.
    const client = new AnthropicVertex({
      projectId,
      region,
      maxRetries: 0,
      ...(settings.baseURL ? { baseURL: settings.baseURL } : {}),
      ...(authClient ? { authClient } : {}),
    });
    kept = { ...settings, client };
  }
  return { client: kept.client, route: 'google-cloud' };
};

/** Test seam: drop the kept client between tests. INTERNAL — imported directly
 * by the co-located tests, never re-exported to consumers. */
export function resetClientForTests(): void {
  kept = null;
}
