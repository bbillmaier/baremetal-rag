import pg from 'pg';
import { config } from './config.ts';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 8 });

/** True when the pgvector extension is installed and in use for the embedding column. */
export let hasPgvector = false;

/**
 * Creates the schema if needed. pgvector is used when the extension can be created;
 * otherwise embeddings are stored as real[] and searched in memory (see vectors.ts).
 */
export async function migrate(): Promise<void> {
  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
    hasPgvector = true;
  } catch {
    hasPgvector = false;
  }

  // If the table already exists, respect whatever embedding type it was created with.
  const existing = await pool.query(
    `SELECT format_type(atttypid, atttypmod) AS t FROM pg_attribute
      WHERE attrelid = to_regclass('chunks') AND attname = 'embedding'`,
  );
  if (existing.rowCount) hasPgvector = String(existing.rows[0].t).startsWith('vector');

  const embType = hasPgvector ? `vector(${config.embedDim})` : 'real[]';

  await pool.query(`
    CREATE TABLE IF NOT EXISTS documents (
      id           serial PRIMARY KEY,
      filename     text NOT NULL UNIQUE,
      title        text NOT NULL,
      kind         text NOT NULL,           -- 'pdf' | 'docx'
      sha256       text NOT NULL,
      pages        int,
      ingested_at  timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS chunks (
      id           serial PRIMARY KEY,
      document_id  int NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      ord          int NOT NULL,            -- reading order within the document
      page_start   int,
      page_end     int,
      section      text NOT NULL DEFAULT '',
      kind         text NOT NULL,           -- 'text' | 'table' | 'figure'
      content      text NOT NULL,
      codes        text[] NOT NULL DEFAULT '{}',
      tsv          tsvector GENERATED ALWAYS AS (
                     setweight(to_tsvector('english', section), 'B') ||
                     setweight(to_tsvector('english', content), 'A')) STORED,
      embedding    ${embType}
    );

    CREATE INDEX IF NOT EXISTS chunks_doc_idx   ON chunks (document_id, ord);
    CREATE INDEX IF NOT EXISTS chunks_tsv_idx   ON chunks USING gin (tsv);
    CREATE INDEX IF NOT EXISTS chunks_codes_idx ON chunks USING gin (codes);
  `);

  if (hasPgvector) {
    await pool.query(
      'CREATE INDEX IF NOT EXISTS chunks_emb_idx ON chunks USING hnsw (embedding vector_cosine_ops)',
    );
  }
}

/** Formats a JS number array for insertion into either a vector or real[] column. */
export function toDbVector(v: number[]): string {
  return hasPgvector ? `[${v.join(',')}]` : `{${v.join(',')}}`;
}
