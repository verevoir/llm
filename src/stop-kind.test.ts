import { describe, it, expect, vi, beforeEach } from 'vitest';

// Every provider SDK is faked at its constructor, as each adapter's own tests
// fake it, so one table can drive every adapter through its exported calls.
vi.mock('@anthropic-ai/sdk', () => import('./test-support/anthropic-sdk.js'));
vi.mock('@anthropic-ai/vertex-sdk', () => import('./test-support/anthropic-vertex-sdk.js'));
vi.mock('openai', () => import('./test-support/openai-sdk.js'));
vi.mock('@google/genai', () => import('./test-support/google-genai.js'));
vi.mock('./claude-cli/session.js', () => import('./test-support/claude-session.js'));
vi.mock('node:child_process', () => import('./test-support/claude-child.js'));

import { SITES, TOOL, siteNamed, type Reply } from './test-support/sites.js';
import * as google from './google/index.js';
import { classifyLlmError, EmptyResponseError } from './index.js';

const CHATS = SITES.filter((s) => s.call === 'chat' && s.stops !== undefined);

const KIND_ROWS = CHATS.flatMap((site) =>
  site.stops!.map(({ word, reason, kind }) => ({
    site,
    name: site.adapter,
    label: [word, reason].filter(Boolean).join('/'),
    reply: { word, reason } as Reply,
    kind,
  }))
);

beforeEach(() => {
  vi.stubEnv('ANTHROPIC_VERTEX_PROJECT_ID', 'proj');
  vi.stubEnv('CLOUD_ML_REGION', 'global');
  vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'proj');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('stopKind', () => {
  it.each(KIND_ROWS)(
    '$name chat: $label is $kind, and stopReason is the word sent',
    async ({ site, reply, kind }) => {
      site.answer(reply);
      expect(await site.invoke()).toMatchObject({ stopReason: reply.word, stopKind: kind });
    }
  );

  it.each(SITES.filter((s) => s.call === 'chatWithTools' && s.cutOff !== undefined))(
    '$adapter chatWithTools reads the same map',
    async (site) => {
      site.answer(site.cutOff!);
      expect(await site.invoke()).toMatchObject({
        stopReason: site.cutOff!.word,
        stopKind: 'max_tokens',
      });
    }
  );

  it("/claude-cli chat: a result that names no stop reason keeps stopReason 'end_turn' and is other", async () => {
    const site = siteNamed('claude-cli.chat (one-shot)');
    site.answer({});
    expect(await site.invoke()).toMatchObject({ stopReason: 'end_turn', stopKind: 'other' });
  });

  it.each(
    CHATS.flatMap((site) =>
      ['invented_word', ''].map((word) => ({ site, name: site.adapter, word }))
    )
  )("$name chat: the unknown word '$word' is other, and nothing throws", async ({ site, word }) => {
    site.answer({ word });
    expect(await site.invoke()).toMatchObject({ stopReason: word, stopKind: 'other' });
  });

  it.each([
    { call: 'chat', calls: false, kind: 'finished' },
    { call: 'chat', calls: true, kind: 'tool_use' },
    { call: 'chatWithTools', calls: false, kind: 'finished' },
    { call: 'chatWithTools', calls: true, kind: 'tool_use' },
  ] as const)(
    '/google $call: STOP with function calls $calls is $kind',
    async ({ call, calls, kind }) => {
      siteNamed(`google.${call}`).answer({ word: 'STOP', calls });
      const result = await google[call]({
        systemPrompt: 's',
        turns: [{ role: 'user', content: 'go' }],
        apiKey: 'k',
        tools: [TOOL],
      });
      expect(result).toMatchObject({ stopReason: 'STOP', stopKind: kind });
    }
  );

  it.each(CHATS.filter((s) => s.throwsEmpty))(
    '$adapter chat: an EmptyResponseError carries the word and its kind',
    async (site) => {
      site.answer({ ...site.cutOff, text: false });
      const err = await site.invoke().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EmptyResponseError);
      expect(err).toMatchObject({ stopReason: site.cutOff!.word, stopKind: 'max_tokens' });
    }
  );

  it.each(CHATS.filter((s) => s.emptyMessage !== undefined))(
    '$adapter chat: that EmptyResponseError’s message is $emptyMessage, its name is Error, and it classifies as an empty response',
    async (site) => {
      site.answer({ ...site.cutOff, text: false });
      const err = (await site.invoke().catch((e: unknown) => e)) as Error;
      expect({ message: err.message, name: err.name, classified: classifyLlmError(err) }).toEqual({
        message: site.emptyMessage,
        name: 'Error',
        classified: { kind: 'empty-response', retryable: false },
      });
    }
  );
});
