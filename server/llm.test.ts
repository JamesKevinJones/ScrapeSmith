import test from 'node:test';
import assert from 'node:assert/strict';
import { Type, type Schema } from '@google/genai';
import { geminiSchemaToJsonSchema, hasGeminiKey, openAICompatibleJson, resolveJsonProvider } from './llm.ts';

test('LLM_BASE_URL routes JSON generation to an OpenAI-compatible provider', () => {
  assert.deepEqual(resolveJsonProvider({ LLM_BASE_URL: 'http://localhost:11434/v1', LLM_MODEL: 'gemma3:4b' }), {
    kind: 'openai-compatible',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: '',
    model: 'gemma3:4b',
  });
  assert.deepEqual(resolveJsonProvider({ GEMINI_API_KEY: 'g' }), { kind: 'gemini' });
});

test('the AI Studio placeholder key does not count as a Gemini key', () => {
  assert.equal(hasGeminiKey({ GEMINI_API_KEY: 'MY_GEMINI_API_KEY' }), false);
  assert.equal(hasGeminiKey({ GEMINI_API_KEY: 'real' }), true);
  assert.equal(hasGeminiKey({}), false);
});

test('Gemini schemas convert to standard JSON Schema', () => {
  const gemini: Schema = {
    type: Type.OBJECT,
    properties: {
      name: { type: Type.STRING, description: 'Name', nullable: true },
      tags: { type: Type.ARRAY, items: { type: Type.STRING } },
      kind: { type: Type.STRING, enum: ['a', 'b'] },
    },
    required: ['name'],
    propertyOrdering: ['name', 'tags', 'kind'],
  };
  assert.deepEqual(geminiSchemaToJsonSchema(gemini), {
    type: 'object',
    properties: {
      name: { type: ['string', 'null'], description: 'Name' },
      tags: { type: 'array', items: { type: 'string' } },
      kind: { type: 'string', enum: ['a', 'b'] },
    },
    required: ['name'],
  });
});

test('openAICompatibleJson sends a json_schema request and returns the text', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 });
  }) as unknown as typeof fetch;

  const text = await openAICompatibleJson(
    { kind: 'openai-compatible', baseUrl: 'http://llm.test/v1/', apiKey: 'k', model: 'm' },
    { system: 'sys', prompt: 'hi', schema: { type: Type.OBJECT, properties: { ok: { type: Type.BOOLEAN } } } },
    fetchImpl
  );

  assert.equal(text, '{"ok":true}');
  const { url, init } = calls[0];
  assert.equal(url, 'http://llm.test/v1/chat/completions');
  assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer k');
  const body = JSON.parse(init.body as string);
  assert.equal(body.model, 'm');
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
  ]);
  assert.deepEqual(body.response_format.json_schema.schema, { type: 'object', properties: { ok: { type: 'boolean' } } });
});

test('HTTP failures carry the status so callers can classify and retry', async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ error: { message: 'slow down' } }), { status: 429 })) as unknown as typeof fetch;
  await assert.rejects(
    openAICompatibleJson(
      { kind: 'openai-compatible', baseUrl: 'http://x/v1', apiKey: '', model: 'm' },
      { prompt: 'hi', schema: { type: Type.OBJECT } },
      fetchImpl
    ),
    (err: unknown) => (err as { status?: number }).status === 429 && /slow down/.test((err as Error).message)
  );
});

test('with a non-Gemini provider, plain URLs are fetched server-side so that provider does the extraction', async () => {
  const { shouldFetchServerSide } = await import('./llm.ts');
  const plain = { hasSessionAuth: false, hasCssSelectors: false, wantsMergedTables: false };
  assert.equal(shouldFetchServerSide(plain, 'gemini'), false); // Gemini default: URL-context grounding
  assert.equal(shouldFetchServerSide(plain, 'openai-compatible'), true);
  assert.equal(shouldFetchServerSide({ ...plain, hasCssSelectors: true }, 'gemini'), true);
});
