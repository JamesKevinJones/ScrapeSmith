// Provider choice for structured-JSON calls. Pure helpers plus one fetch call.
// LLM_BASE_URL set: any OpenAI-compatible endpoint (OpenAI, Anthropic's compat layer,
// Gemini's /openai/, Groq, OpenRouter, Z.ai, Ollama). Unset: Gemini, as before.
// Google Search and URL-context grounding are Gemini-only and stay on Gemini.
import type { Schema } from '@google/genai';

type Env = Record<string, string | undefined>;

export type JsonProvider =
  | { kind: 'openai-compatible'; baseUrl: string; apiKey: string; model: string }
  | { kind: 'gemini' };

export function resolveJsonProvider(env: Env = process.env): JsonProvider {
  if (env.LLM_BASE_URL) {
    return {
      kind: 'openai-compatible',
      baseUrl: env.LLM_BASE_URL,
      apiKey: env.LLM_API_KEY ?? '', // local servers like Ollama need none
      model: env.LLM_MODEL || 'gpt-4.1-mini',
    };
  }
  return { kind: 'gemini' };
}

/**
 * Fetch the page on our server (then extract from its text) instead of asking Gemini to
 * read the URL. Gemini's URL-context tool doesn't exist elsewhere, so with another
 * provider the server fetch is the primary path; URL context stays a fallback for
 * pages the server can't read.
 */
export function shouldFetchServerSide(
  req: { hasSessionAuth: boolean; hasCssSelectors: boolean; wantsMergedTables: boolean },
  providerKind: JsonProvider['kind']
): boolean {
  return req.hasSessionAuth || req.hasCssSelectors || req.wantsMergedTables || providerKind === 'openai-compatible';
}

/** AI Studio exports ship a placeholder; it is not a key. */
export function hasGeminiKey(env: Env = process.env): boolean {
  const key = env.GEMINI_API_KEY;
  return Boolean(key && key !== 'MY_GEMINI_API_KEY');
}

type JsonSchemaOut = Record<string, unknown>;

/** Gemini's Schema (uppercase Type enum, `nullable`) to standard JSON Schema. */
export function geminiSchemaToJsonSchema(schema: Schema): JsonSchemaOut {
  const out: JsonSchemaOut = {};
  const type = schema.type && schema.type !== 'TYPE_UNSPECIFIED' ? String(schema.type).toLowerCase() : undefined;
  if (type) out.type = schema.nullable ? [type, 'null'] : type;
  if (schema.description) out.description = schema.description;
  if (schema.enum) out.enum = schema.enum;
  if (schema.items) out.items = geminiSchemaToJsonSchema(schema.items);
  if (schema.properties) {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([k, v]) => [k, geminiSchemaToJsonSchema(v)])
    );
  }
  if (schema.required) out.required = schema.required;
  if (schema.anyOf) out.anyOf = schema.anyOf.map(geminiSchemaToJsonSchema);
  return out;
}

export class LlmHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'LlmHttpError';
    this.status = status;
  }
}

/** One chat completion constrained to `schema`. Returns the raw text for the caller to parse. */
export async function openAICompatibleJson(
  provider: Extract<JsonProvider, { kind: 'openai-compatible' }>,
  call: { system?: string; prompt: string; schema: Schema },
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  const messages = [
    ...(call.system ? [{ role: 'system', content: call.system }] : []),
    { role: 'user', content: call.prompt },
  ];

  const response = await fetchImpl(`${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: provider.model,
      max_tokens: 8192,
      messages,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'output', schema: geminiSchemaToJsonSchema(call.schema) },
      },
    }),
  });

  if (!response.ok) {
    const detail = await response
      .json()
      .then((b) => {
        const message = (b as { error?: { message?: unknown } }).error?.message;
        return typeof message === 'string' ? message : '';
      })
      .catch(() => '');
    throw new LlmHttpError(response.status, `Model provider error ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
  }

  const payload = (await response.json()) as { choices?: { message?: { content?: string | null } }[] };
  return payload.choices?.[0]?.message?.content ?? '';
}
