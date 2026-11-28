import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the OpenAI SDK before importing the adapter. SambaNova speaks the
// Chat Completions API via the shared OpenAI-compatible factory.
vi.mock('openai', () => import('../test-support/openai-sdk.js'));

import {
  chatCompletionsCreate as mockCreate,
  textCompletion,
  toolCallCompletion,
} from '../test-support/openai-sdk.js';
import { chatWithToolLoop } from './index.js';
import { setModelSpanSink } from '../index.js';

const TOOL = {
  name: 'record',
  description: 'record a thing',
  input_schema: { type: 'object' as const, properties: { x: { type: 'number' } } },
};

describe('samba — model-span emission', () => {
  beforeEach(() => mockCreate.mockReset());
  afterEach(() => setModelSpanSink(null));

  it('a throwing sink is fail-soft — the tool loop completes with an unaffected result', async () => {
    mockCreate
      .mockResolvedValueOnce(toolCallCompletion())
      .mockResolvedValueOnce(textCompletion('done'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setModelSpanSink(() => {
      throw new Error('sink boom');
    });

    const executor = vi.fn(async () => 'recorded');
    const r = await chatWithToolLoop({
      systemPrompt: 'sys',
      turns: [{ role: 'user', content: 'go' }],
      tools: [TOOL],
      executor,
      apiKey: 'sk-test',
    });
    warn.mockRestore();

    expect(r.text).toBe('done');
    expect(r.iterations).toBe(2);
    expect(executor).toHaveBeenCalledOnce();
    expect(r.toolResults[0]).toMatchObject({ content: 'recorded', isError: false });
    expect(r.usage.outputTokens).toBe(13); // 5 + 8 summed across iterations
  });
});
