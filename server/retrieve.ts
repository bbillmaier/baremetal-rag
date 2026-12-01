/**
 * Hybrid retrieval:
 *   1. dense   - embedding similarity (pgvector HNSW, or in-memory fallback)
 *   2. sparse  - Postgres full-text search (OR of query terms, ranked by ts_rank_cd)
 *   3. codes   - exact match on extracted fault codes / part numbers
 * fused with Reciprocal Rank Fusion, then re-scored by a cross-encoder reranker.
 */
import { config } from './config.ts';
import { hasPgvector, pool, toDbVector } from './db.ts';
import { extractCodes } from './ingest/codes.ts';
import { embed, rerank } from './llm.ts';
import { memorySearch } from './vectors.ts';

export type Source = {
  chunkId: number;
  documentId: number;
  filename: string;
  title: string;
  docKind: string;
  kind: string;
  pageStart: number | null;
  pageEnd: number | null;
  section: string;
  content: string;
  score: number;
  matchedCodes: string[];
};

export type RetrieveResult = {
  sources: Source[];
  codes: string[];
  timings: Record<string, number>;
  reranked: boolean;
};

const RRF_K = 60;

export async function retrieve(query: string, k = config.contextChunks): Promise<RetrieveResult> {
  const timings: Record<string, number> = {};
  const lap = (name: string, t: number) => (timings[name] = Date.now() - t);
  const codes = extractCodes(query);

  let t = Date.now();
  const [qvec] = await embed([query], 'query');
  lap('embedMs', t);

  t = Date.now();
  const n = config.retrieveCandidates;
  const [dense, sparse, coded] = await Promise.all([
    hasPgvector
      ? pool.query('SELECT id FROM chunks ORDER BY embedding <=> $1 LIMIT $2', [toDbVector(qvec), n]).then((r) => r.rows.map((x) => x.id as number))
      : memorySearch(qvec, n),
    pool
      .query(
        `SELECT id FROM chunks, (SELECT nullif(replace(plainto_tsquery('english', $1)::text, '&', '|'), '')::tsquery AS q) x
          WHERE x.q IS NOT NULL AND tsv @@ x.q ORDER BY ts_rank_cd(tsv, x.q, 1) DESC LIMIT $2`,
        [query, n],
      )
      .then((r) => r.rows.map((x) => x.id as number)),
    codes.length
      ? pool
          .query(
            `SELECT id FROM chunks WHERE codes && $1::text[]
              ORDER BY cardinality(ARRAY(SELECT unnest(codes) INTERSECT SELECT unnest($1::text[]))) DESC, id LIMIT 20`,
            [codes],
          )
          .then((r) => r.rows.map((x) => x.id as number))
      : Promise.resolve([] as number[]),
  ]);
  lap('searchMs', t);

  // Reciprocal Rank Fusion. Exact code hits count double: if someone types "P0420", a chunk containing it matters most.
  const fused = new Map<number, number>();
  const add = (ids: number[], weight: number) => ids.forEach((id, rank) => fused.set(id, (fused.get(id) ?? 0) + weight / (RRF_K + rank + 1)));
  add(dense, 1);
  add(sparse, 1);
  add(coded, 2);
  const candidateIds = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, config.rerankTopN).map(([id]) => id);
  if (!candidateIds.length) return { sources: [], codes, timings, reranked: false };

  const { rows } = await pool.query(
    `SELECT c.id, c.document_id, c.kind, c.page_start, c.page_end, c.section, c.content, c.codes,
            d.filename, d.title, d.kind AS doc_kind
       FROM chunks c JOIN documents d ON d.id = c.document_id
      WHERE c.id = ANY($1::int[])`,
    [candidateIds],
  );
  const byId = new Map(rows.map((r) => [r.id as number, r]));
  let candidates: Source[] = candidateIds
    .filter((id) => byId.has(id))
    .map((id) => {
      const r = byId.get(id)!;
      return {
        chunkId: r.id, documentId: r.document_id, filename: r.filename, title: r.title, docKind: r.doc_kind,
        kind: r.kind, pageStart: r.page_start, pageEnd: r.page_end, section: r.section, content: r.content,
        score: fused.get(id)!, matchedCodes: (r.codes as string[]).filter((c) => codes.includes(c)),
      };
    });

  // Rerank with the cross-encoder. If the reranker is down, fall back to fused order.
  let reranked = false;
  t = Date.now();
  try {
    const scores = await rerank(query, candidates.map((c) => `${c.title}\n${c.section}\n${c.content}`));
    candidates = scores.map((s) => ({ ...candidates[s.index], score: s.score + (candidates[s.index].matchedCodes.length ? 1 : 0) }));
    candidates.sort((a, b) => b.score - a.score);
    reranked = true;
  } catch (e) {
    console.warn('reranker unavailable, using fused ranking:', (e as Error).message);
  }
  lap('rerankMs', t);

  return { sources: candidates.slice(0, k), codes, timings, reranked };
}
