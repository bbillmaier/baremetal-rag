import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { config } from '../config.ts';
import { pool, toDbVector } from '../db.ts';
import { chat, embed } from '../llm.ts';
import { chunkBlocks, type Chunk } from './chunk.ts';
import { extractCodes } from './codes.ts';
import { parseFile } from './parse.ts';
import { canRender, renderPdfPage } from './render.ts';
import type { ParsedDoc } from './types.ts';

export type IngestOptions = {
  force?: boolean;
  /** Describe up to this many diagrams per document with the vision model (slow on CPU; cached). */
  describeDiagrams?: number;
  log?: (msg: string) => void;
};

const EMBED_BATCH = 16;

export async function ingestFile(path: string, opts: IngestOptions = {}): Promise<{ skipped: boolean; chunks: number }> {
  const log = opts.log ?? console.log;
  const filename = basename(path);
  const bytes = await readFile(path);
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  const existing = await pool.query('SELECT id, sha256 FROM documents WHERE filename = $1', [filename]);
  if (existing.rowCount && existing.rows[0].sha256 === sha256 && !opts.force) {
    log(`= ${filename}: unchanged, skipping`);
    return { skipped: true, chunks: 0 };
  }

  let t = Date.now();
  const doc = await parseFile(path);
  const chunks = chunkBlocks(doc.blocks, new Set(doc.diagramPages));
  log(`  ${filename}: parsed ${doc.pages} pages -> ${doc.blocks.length} blocks -> ${chunks.length} chunks (${Date.now() - t} ms)`);

  if (opts.describeDiagrams) {
    const extra = await describeDiagrams(path, sha256, doc, opts.describeDiagrams, log);
    for (const c of extra) chunks.push({ ...c, ord: chunks.length });
  }

  t = Date.now();
  const embeddings: number[][] = [];
  for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
    const batch = chunks.slice(i, i + EMBED_BATCH);
    embeddings.push(...(await embed(batch.map((c) => embedText(doc.title, c)), 'document')));
    if (i % (EMBED_BATCH * 10) === 0) log(`  embedding ${Math.min(i + EMBED_BATCH, chunks.length)}/${chunks.length}`);
  }
  log(`  embedded ${chunks.length} chunks (${Date.now() - t} ms)`);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM documents WHERE filename = $1', [filename]);
    const kind = extname(path).slice(1).toLowerCase();
    const { rows } = await client.query(
      'INSERT INTO documents (filename, title, kind, sha256, pages) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [filename, doc.title, kind, sha256, doc.pages],
    );
    const docId = rows[0].id;
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      await client.query(
        `INSERT INTO chunks (document_id, ord, page_start, page_end, section, kind, content, codes, embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [docId, c.ord, c.pageStart, c.pageEnd, c.section, c.kind, c.content, c.codes, toDbVector(embeddings[i])],
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  log(`+ ${filename}: ${chunks.length} chunks stored`);
  return { skipped: false, chunks: chunks.length };
}

/** The document title and section path are embedded with the content so they inform similarity. */
const embedText = (title: string, c: Chunk) => `${title}\n${c.section}\n${c.content}`;

// ------------------------------------------------------------------ diagram descriptions

const DESCRIBE_PROMPT = (title: string, page: number, caption: string) =>
  `This image is from a maintenance document ("${title}", page ${page}).${caption ? ` Caption: "${caption}".` : ''}
Describe the diagram or illustration for a technician searching the manual: what component or system it shows, the labeled parts, and any procedure steps, measurements, settings or values shown in it.
Write plain text, under 150 words. If there is no diagram or illustration, reply exactly: NONE`;

async function describeDiagrams(path: string, sha: string, doc: ParsedDoc, max: number, log: (m: string) => void): Promise<Chunk[]> {
  const cacheDir = join(config.derivedDir, 'diagrams');
  await mkdir(cacheDir, { recursive: true });

  type Target = { page: number; caption: string; image: () => Promise<Buffer | null> };
  const targets: Target[] = [];
  const captions = new Map<number, string>();
  for (const b of doc.blocks) if (b.kind === 'figure' && !captions.has(b.page)) captions.set(b.page, b.text);

  if (doc.images?.length) {
    for (const img of doc.images) targets.push({ page: img.page, caption: img.alt, image: async () => img.data() });
  } else if (extname(path).toLowerCase() === '.pdf') {
    if (!(await canRender())) {
      log('  ! @napi-rs/canvas not installed: cannot render PDF pages, skipping diagram descriptions');
      return [];
    }
    // Captioned pages first: they are almost always real figures.
    const pages = [...doc.diagramPages].sort((a, b) => Number(captions.has(b)) - Number(captions.has(a)) || a - b);
    for (const p of pages) targets.push({ page: p, caption: captions.get(p) ?? '', image: () => renderPdfPage(path, p) });
  }

  const out: Chunk[] = [];
  for (const [i, t] of targets.slice(0, max).entries()) {
    // Keyed by file hash + target index, so re-ingesting an unchanged file reuses every description.
    const cacheFile = join(cacheDir, `${sha.slice(0, 16)}-${i}-p${t.page}.txt`);
    let text: string;
    if (existsSync(cacheFile)) text = await readFile(cacheFile, 'utf8');
    else {
      const png = await t.image();
      if (!png) continue;
      const started = Date.now();
      text = (
        await chat(
          [{ role: 'user', content: [
            { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
            { type: 'text', text: DESCRIBE_PROMPT(doc.title, t.page, t.caption) },
          ] }],
          { maxTokens: 250, temperature: 0.1 },
        )
      ).trim();
      await writeFile(cacheFile, text);
      log(`  described diagram on page ${t.page} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    }
    if (!text || /^NONE\b/i.test(text)) continue;
    const content = `${t.caption ? t.caption + '\n' : ''}Diagram description (auto-generated from the image on page ${t.page}): ${text}`;
    out.push({ ord: 0, pageStart: t.page, pageEnd: t.page, section: '', kind: 'figure', content, codes: extractCodes(content) });
  }
  return out;
}
