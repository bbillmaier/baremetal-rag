/**
 * Thin clients for the three llama.cpp servers. Uses only built-in fetch.
 * The chat endpoint is OpenAI-compatible, so CHAT_URL can point at any
 * compatible local server (llama.cpp, vLLM, Ollama) without code changes.
 */
import { config } from './config.ts';

async function post<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  return res.json() as Promise<T>;
}

// ---------------------------------------------------------------- embeddings

/** nomic-embed has an 8k-token window but quality drops on long inputs; chunks stay well under. */
const MAX_EMBED_CHARS = 4000;

export async function embed(texts: string[], kind: 'query' | 'document'): Promise<number[][]> {
  const prefix = kind === 'query' ? config.embedQueryPrefix : config.embedDocPrefix;
  const input = texts.map((t) => prefix + t.slice(0, MAX_EMBED_CHARS));
  const out = await post<{ data: { index: number; embedding: number[] }[] }>(
    `${config.embedUrl}/v1/embeddings`,
    { input },
  );
  return out.data.sort((a, b) => a.index - b.index).map((d) => normalize(d.embedding));
}

function normalize(v: number[]): number[] {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

// ---------------------------------------------------------------- reranker

export async function rerank(query: string, documents: string[]): Promise<{ index: number; score: number }[]> {
  if (!documents.length) return [];
  const out = await post<{ results: { index: number; relevance_score: number }[] }>(
    `${config.rerankUrl}/v1/rerank`,
    { query, documents, top_n: documents.length },
  );
  return out.results.map((r) => ({ index: r.index, score: r.relevance_score })).sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------- chat

export type ChatContent = string | ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[];
export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: ChatContent };

export type ChatOptions = { maxTokens?: number; temperature?: number; signal?: AbortSignal };

const chatBody = (messages: ChatMessage[], o: ChatOptions, stream: boolean) => ({
  messages,
  stream,
  max_tokens: o.maxTokens ?? 700,
  temperature: o.temperature ?? 0.2,
  // Qwen3.x: skip the hidden reasoning phase. On CPU it would add many seconds of silence.
  chat_template_kwargs: { enable_thinking: false },
  ...(stream ? { stream_options: { include_usage: true } } : {}),
});

export async function chat(messages: ChatMessage[], o: ChatOptions = {}): Promise<string> {
  const out = await post<{ choices: { message: { content: string } }[] }>(
    `${config.chatUrl}/v1/chat/completions`,
    chatBody(messages, o, false),
    o.signal,
  );
  return out.choices[0]?.message.content ?? '';
}

export type StreamStats = { promptTokens?: number; completionTokens?: number; promptMs?: number; genMs?: number };

/** Streams the answer token by token. Returns llama.cpp timing stats when available. */
export async function* chatStream(messages: ChatMessage[], o: ChatOptions = {}): AsyncGenerator<string, StreamStats> {
  const res = await fetch(`${config.chatUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody(messages, o, true)),
    signal: o.signal,
  });
  if (!res.ok || !res.body) throw new Error(`chat -> HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);

  const stats: StreamStats = {};
  const decoder = new TextDecoder();
  let buf = '';
  for await (const part of res.body) {
    buf += decoder.decode(part as Uint8Array, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return stats;
      const evt = JSON.parse(data);
      const delta = evt.choices?.[0]?.delta?.content;
      if (delta) yield delta;
      if (evt.timings) {
        stats.promptTokens = evt.timings.prompt_n;
        stats.promptMs = evt.timings.prompt_ms;
        stats.completionTokens = evt.timings.predicted_n;
        stats.genMs = evt.timings.predicted_ms;
      }
    }
  }
  return stats;
}

// ---------------------------------------------------------------- health

export async function health(): Promise<Record<string, boolean>> {
  const check = async (url: string) => {
    try {
      const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1500) });
      return r.ok;
    } catch {
      return false;
    }
  };
  const [chat, embedding, reranker] = await Promise.all([check(config.chatUrl), check(config.embedUrl), check(config.rerankUrl)]);
  return { chat, embedding, reranker };
}
