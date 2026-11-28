import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';

// Every provider SDK is mocked at its constructor, before any adapter is
// imported, so one file reaches every span. The claude-cli transport is mocked
// where its own tests mock it: the session module and `node:child_process`.
vi.mock('@anthropic-ai/sdk', () => import('./test-support/anthropic-sdk.js'));
vi.mock('@anthropic-ai/vertex-sdk', () => import('./test-support/anthropic-vertex-sdk.js'));
vi.mock('openai', () => import('./test-support/openai-sdk.js'));
vi.mock('@google/genai', () => import('./test-support/google-genai.js'));
vi.mock('./claude-cli/session.js', () => import('./test-support/claude-session.js'));
vi.mock('node:child_process', () => import('./test-support/claude-child.js'));

import { anthropicStream } from './test-support/anthropic-sdk.js';
import { vertexStream } from './test-support/anthropic-vertex-sdk.js';
import { chatCompletionsCreate, responsesCreate } from './test-support/openai-sdk.js';
import { generateContent } from './test-support/google-genai.js';
import { spawn as mockSpawn } from './test-support/claude-child.js';
import { runSessionTurn } from './test-support/claude-session.js';
import {
  ANTHROPIC_SHAPE,
  FULL,
  SITES,
  defined,
  type Count,
  type Counts,
  type Site,
} from './test-support/sites.js';
import * as claudeCli from './claude-cli/index.js';
import { setModelSpanSink, type ModelSpan } from './audit-hook.js';
import {
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_OUTPUT_TOKENS,
} from './otel.js';

const ATTRIBUTE: Record<Count, string> = {
  input: ATTR_GEN_AI_USAGE_INPUT_TOKENS,
  output: ATTR_GEN_AI_USAGE_OUTPUT_TOKENS,
  cacheRead: ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  cacheWrite: ATTR_GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
};

/** Answer with `usage` (or none), make one call, return what it returns. */
function run(site: Site, usage: Record<string, unknown> | undefined) {
  site.answer({ usage });
  return site.invoke();
}

// ── The cases: each count absent, each count 0, no usage at all ──────────

const COUNTS: Count[] = ['input', 'output', 'cacheRead', 'cacheWrite'];

interface Case {
  name: string;
  site: Site;
  /** The counts the provider's reply carries; `undefined` is no usage
   * object at all. */
  counts: Counts | undefined;
}

function without(c: Count): Counts {
  const { [c]: _omitted, ...rest } = FULL;
  return rest;
}

const CASES: Case[] = SITES.flatMap((site) => [
  ...site.shape.fields.map((c) => ({
    name: `${site.site}: no ${c} count`,
    site,
    counts: without(c),
  })),
  ...site.shape.fields.map((c) => ({
    name: `${site.site}: a ${c} count of 0`,
    site,
    counts: { ...FULL, [c]: 0 },
  })),
  {
    name: `${site.site}: no usage ${site.toleratesNoUsage ? 'object' : 'field at all'}`,
    site,
    counts: site.toleratesNoUsage ? undefined : {},
  },
]);

/** The span's four usage attributes, and no others. */
function usageAttributesOf(attributes: Record<string, unknown>): Record<string, unknown> {
  const names = COUNTS.map((c) => ATTRIBUTE[c]);
  return Object.fromEntries(Object.entries(attributes).filter(([k]) => names.includes(k)));
}

/** A compatible reply whose only output count is a reasoning one, and whose
 * `total_tokens` shows it outside `completion_tokens`. */
const REASONING_ONLY = {
  prompt_tokens: 100,
  completion_tokens_details: { reasoning_tokens: 9 },
  total_tokens: 109,
};

const SPLIT_5M = 'verevoir.llm.cache_creation.ephemeral_5m_input_tokens';
const SPLIT_1H = 'verevoir.llm.cache_creation.ephemeral_1h_input_tokens';

/** The Anthropic-shaped sites' cache-write split: the reply's
 * `cache_creation` breakdown, and the two split attributes it gives. */
const SPLIT_CASES = SITES.filter((s) => s.shape === ANTHROPIC_SHAPE).flatMap((site) => [
  { name: `${site.site}: no cache_creation breakdown`, site, breakdown: undefined, span: {} },
  {
    name: `${site.site}: both splits`,
    site,
    breakdown: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
    span: { [SPLIT_5M]: 10, [SPLIT_1H]: 20 },
  },
  {
    name: `${site.site}: a 5-minute split of 0 and no 1-hour split`,
    site,
    breakdown: { ephemeral_5m_input_tokens: 0 },
    span: { [SPLIT_5M]: 0 },
  },
]);

// ── The tests ────────────────────────────────────────────────────────────

describe('every adapter — a usage count the provider gave no value for is unset on the span', () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  const ENV = ['ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'GOOGLE_CLOUD_PROJECT'];
  const saved: Record<string, string | undefined> = {};

  beforeAll(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
  });

  afterAll(async () => {
    await provider.shutdown();
  });

  beforeEach(() => {
    for (const k of ENV) saved[k] = process.env[k];
    process.env.ANTHROPIC_VERTEX_PROJECT_ID = 'proj-a';
    process.env.CLOUD_ML_REGION = 'region-a';
    process.env.GOOGLE_CLOUD_PROJECT = 'proj-a';
    for (const m of [
      anthropicStream,
      vertexStream,
      chatCompletionsCreate,
      responsesCreate,
      generateContent,
      runSessionTurn,
      mockSpawn,
    ]) {
      m.mockReset();
    }
    claudeCli.resetClaudeCliVersionCacheForTests();
    exporter.reset();
  });

  afterEach(() => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const wireOf = ({ site, counts }: Case) =>
    counts === undefined ? undefined : site.shape.wire(counts);

  /** Make one call of `site` with every count present, the sink recording. */
  async function sunkFrom(site: Site) {
    const sunk: ModelSpan[] = [];
    setModelSpanSink((span) => {
      sunk.push(span);
    });
    try {
      const reply = await run(site, site.shape.wire(FULL));
      return { reply, sunk };
    } finally {
      setModelSpanSink(null);
    }
  }

  it.each(CASES)(
    '$name: each usage attribute is the provider’s value, or unset where it gave none',
    async (c) => {
      await run(c.site, wireOf(c));

      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(1);
      const expected = c.site.shape.span(c.counts ?? {});
      expect(usageAttributesOf(spans[0].attributes)).toEqual(
        defined(Object.fromEntries(COUNTS.map((k) => [ATTRIBUTE[k], expected[k]])))
      );
    }
  );

  it.each(CASES)(
    '$name: the returned counts are the provider’s, 0 where it gave none',
    async (c) => {
      const reply = await run(c.site, wireOf(c));

      expect(reply.usage).toMatchObject(c.site.shape.returned(c.counts ?? {}));
    }
  );

  it.each(SITES)(
    '$site: the span says $spanProvider; the returned usage and the sink say $usageProvider',
    async (site) => {
      const { reply, sunk } = await sunkFrom(site);

      expect({
        span: exporter.getFinishedSpans().map((s) => s.attributes[ATTR_GEN_AI_PROVIDER_NAME]),
        usage: reply.usage.provider,
        sink: sunk.map((span) => span.provider),
      }).toEqual({
        span: [site.spanProvider],
        usage: site.usageProvider,
        sink: [site.usageProvider],
      });
    }
  );

  it.each(SITES)(
    '$site: the sink’s one span has scope $scope, route $route, and the call’s input and output counts',
    async (site) => {
      const { sunk } = await sunkFrom(site);

      const { inputTokens, outputTokens } = site.shape.returned(FULL);
      expect(
        sunk.map(({ scope, route, inputTokens, outputTokens }) => ({
          scope,
          route,
          inputTokens,
          outputTokens,
        }))
      ).toEqual([{ scope: site.scope, route: site.route, inputTokens, outputTokens }]);
    }
  );

  it.each(SITES)('$site: the returned providerRequestId is $providerRequestId', async (site) => {
    const reply = await run(site, site.shape.wire(FULL));

    expect(reply.usage.providerRequestId).toBe(site.providerRequestId);
  });

  it.each(SITES.filter((s) => s.reasoningOnlyOutput !== undefined))(
    '$site: a reply with only a reasoning output count gives the span the adapter’s count of it, or none',
    async (site) => {
      await run(site, REASONING_ONLY);

      expect(exporter.getFinishedSpans()[0].attributes[ATTRIBUTE.output]).toBe(
        site.reasoningOnlyOutput ?? undefined
      );
    }
  );

  it.each(SPLIT_CASES)(
    '$name: each split attribute is the provider’s value, or unset where it gave none',
    async ({ site, breakdown, span }) => {
      await run(site, { ...ANTHROPIC_SHAPE.wire(FULL), ...defined({ cache_creation: breakdown }) });

      const attributes = exporter.getFinishedSpans()[0].attributes;
      expect(
        Object.fromEntries(
          Object.entries(attributes).filter(([k]) => k === SPLIT_5M || k === SPLIT_1H)
        )
      ).toEqual(span);
    }
  );
});
