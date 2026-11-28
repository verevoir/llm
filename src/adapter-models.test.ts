import { describe, it, expect } from 'vitest';
import * as deepseek from './deepseek/index.js';
import * as google from './google/index.js';
import * as mistral from './mistral/index.js';
import * as openai from './openai/index.js';
import * as samba from './samba/index.js';
import { modelLabel, normalizeModelId, type ModelClass, type RatesTable } from './index.js';

/** One adapter's exported model table, and what importing it registers. */
interface Row {
  adapter: string;
  exported: {
    PROVIDER: string;
    BASE_URL?: string;
    models: Readonly<Record<ModelClass, string>>;
    rates: RatesTable;
  };
  provider: string;
  /** The OpenAI-compatible base URL, on the adapters that export one. */
  baseUrl?: string;
  /** The model id of each class named. */
  models: Partial<Record<ModelClass, string>>;
  /** The label `modelLabel` gives each id once the adapter is imported. */
  labels: Record<string, string>;
  /** The identity `normalizeModelId` gives each id once the adapter is imported. */
  families: Record<string, { provider: string; family: string }>;
}

const ROWS: Row[] = [
  {
    adapter: '/deepseek',
    exported: deepseek,
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    models: { reasoning: 'deepseek-reasoner', extraction: 'deepseek-chat' },
    labels: { 'deepseek-reasoner': 'DeepSeek Reasoner', 'deepseek-chat': 'DeepSeek Chat' },
    families: {},
  },
  {
    adapter: '/google',
    exported: google,
    provider: 'google',
    models: { reasoning: 'gemini-2.5-pro', extraction: 'gemini-2.5-flash' },
    labels: { 'gemini-2.5-pro': 'Gemini Pro', 'gemini-2.5-flash': 'Gemini Flash' },
    families: {},
  },
  {
    adapter: '/mistral',
    exported: mistral,
    provider: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    // Extraction is the small model; drafting falls up to the large one.
    models: {
      reasoning: 'mistral-large-latest',
      extraction: 'mistral-small-latest',
      drafting: 'mistral-large-latest',
    },
    labels: { 'mistral-small-latest': 'Mistral Small' },
    families: { 'mistral-large-latest': { provider: 'mistral', family: 'large' } },
  },
  {
    adapter: '/openai',
    exported: openai,
    provider: 'openai',
    models: { reasoning: 'gpt-5', extraction: 'gpt-5-mini' },
    labels: { 'gpt-5': 'GPT-5', 'gpt-5-mini': 'GPT-5 Mini' },
    families: {},
  },
  {
    adapter: '/samba',
    exported: samba,
    provider: 'samba',
    baseUrl: 'https://api.sambanova.ai/v1',
    // Ids from the live catalogue; drafting falls up to Llama-70B.
    models: {
      reasoning: 'Meta-Llama-3.3-70B-Instruct',
      extraction: 'DeepSeek-V3.2',
      drafting: 'Meta-Llama-3.3-70B-Instruct',
    },
    labels: { 'DeepSeek-V3.2': 'DeepSeek V3.2' },
    families: {
      'Meta-Llama-3.3-70B-Instruct': { provider: 'samba', family: 'llama-70b' },
      // A V3 point-release the catalogue does not list normalises by its prefix.
      'DeepSeek-V3.9': { provider: 'samba', family: 'deepseek-v3' },
    },
  },
];

const mapKeys = <T>(keys: string[], f: (k: string) => T) =>
  Object.fromEntries(keys.map((k) => [k, f(k)]));

describe('every adapter — its exported model table', () => {
  it.each(ROWS)('$adapter: its provider id, base URL and model ids', (row) => {
    const classes = Object.keys(row.models) as ModelClass[];
    expect({
      provider: row.exported.PROVIDER,
      baseUrl: row.exported.BASE_URL,
      models: mapKeys(classes, (c) => row.exported.models[c as ModelClass]),
    }).toEqual({ provider: row.provider, baseUrl: row.baseUrl, models: row.models });
  });

  it.each(ROWS)(
    '$adapter: a rate tuple of two numbers for every model in the class table',
    (row) => {
      const ids = Object.values(row.exported.models);
      expect(mapKeys(ids, (id) => row.exported.rates[id])).toEqual(
        mapKeys(ids, () => [expect.any(Number), expect.any(Number)])
      );
    }
  );

  it.each(ROWS)('$adapter: importing it registers its labels and model families', (row) => {
    expect({
      labels: mapKeys(Object.keys(row.labels), modelLabel),
      families: mapKeys(Object.keys(row.families), normalizeModelId),
    }).toEqual({ labels: row.labels, families: row.families });
  });
});
