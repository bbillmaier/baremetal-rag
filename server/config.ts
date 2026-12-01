import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '..');

if (existsSync(resolve(ROOT, '.env'))) process.loadEnvFile(resolve(ROOT, '.env'));

const env = (k: string, d = '') => process.env[k] ?? d;
const num = (k: string, d: number) => {
  const v = process.env[k];
  return v && v.trim() !== '' ? Number(v) : d;
};
const path = (k: string, d: string) => resolve(ROOT, env(k, d));

export const config = {
  databaseUrl: env('DATABASE_URL', 'postgres://rag:rag@localhost:5433/rag'),
  port: num('PORT', 3000),

  llamaServerBin: path('LLAMA_SERVER_BIN', process.platform === 'win32' ? 'runtime/bin/llama-server.exe' : 'runtime/bin/llama-server'),
  chatModel: path('CHAT_MODEL', 'runtime/models/Qwen3.5-4B-Q4_K_M.gguf'),
  chatMmproj: env('CHAT_MMPROJ') ? path('CHAT_MMPROJ', '') : '',
  embedModel: path('EMBED_MODEL', 'runtime/models/nomic-embed-text-v1.5.Q8_0.gguf'),
  rerankModel: path('RERANK_MODEL', 'runtime/models/bge-reranker-v2-m3-Q8_0.gguf'),
  chatUrl: env('CHAT_URL', 'http://127.0.0.1:8081'),
  embedUrl: env('EMBED_URL', 'http://127.0.0.1:8082'),
  rerankUrl: env('RERANK_URL', 'http://127.0.0.1:8083'),
  chatCtx: num('CHAT_CTX', 8192),
  chatThreads: num('CHAT_THREADS', 0),
  embedThreads: num('EMBED_THREADS', 4),
  rerankThreads: num('RERANK_THREADS', 4),

  embedDim: num('EMBED_DIM', 768),
  embedQueryPrefix: env('EMBED_QUERY_PREFIX', 'search_query: '),
  embedDocPrefix: env('EMBED_DOC_PREFIX', 'search_document: '),

  retrieveCandidates: num('RETRIEVE_CANDIDATES', 40),
  rerankTopN: num('RERANK_TOP_N', 20),
  contextChunks: num('CONTEXT_CHUNKS', 5),

  docsDir: path('DOCS_DIR', 'data/docs'),
  derivedDir: path('DERIVED_DIR', 'data/derived'),
};
