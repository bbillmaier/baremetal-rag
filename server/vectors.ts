/**
 * Fallback vector search for Postgres servers without the pgvector extension.
 * Loads all embeddings into one Float32Array and does a brute-force dot product
 * (vectors are normalized, so dot = cosine). At 768 dims this is ~3 KB per chunk:
 * 30k chunks is ~90 MB and a search takes a few milliseconds on a modern CPU.
 */
import { pool } from './db.ts';
import { config } from './config.ts';

let ids = new Int32Array(0);
let matrix = new Float32Array(0);
let signature = '';

async function refresh() {
  const sig = await pool.query('SELECT count(*)::int AS n, coalesce(max(id), 0)::int AS m FROM chunks');
  const s = `${sig.rows[0].n}:${sig.rows[0].m}`;
  if (s === signature) return;
  const { rows } = await pool.query('SELECT id, embedding FROM chunks WHERE embedding IS NOT NULL ORDER BY id');
  const dim = config.embedDim;
  ids = new Int32Array(rows.length);
  matrix = new Float32Array(rows.length * dim);
  rows.forEach((r, i) => {
    ids[i] = r.id;
    matrix.set(r.embedding as number[], i * dim);
  });
  signature = s;
}

export async function memorySearch(query: number[], limit: number): Promise<number[]> {
  await refresh();
  const dim = config.embedDim;
  const scores = new Float32Array(ids.length);
  for (let i = 0; i < ids.length; i++) {
    let s = 0;
    const off = i * dim;
    for (let d = 0; d < dim; d++) s += matrix[off + d] * query[d];
    scores[i] = s;
  }
  return [...scores.keys()].sort((a, b) => scores[b] - scores[a]).slice(0, limit).map((i) => ids[i]);
}
