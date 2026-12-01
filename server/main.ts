/**
 * HTTP API + static web UI, on node:http (no framework dependency).
 *
 *   GET    /api/health                 db / model server status
 *   GET    /api/documents              ingested documents
 *   POST   /api/documents              upload a PDF/DOCX (raw body, X-Filename header); streams NDJSON progress
 *   DELETE /api/documents/:id          remove a document and its file
 *   GET    /api/documents/:id/file     original file (PDF opens at #page=N in the browser viewer)
 *   GET    /api/documents/:id/view     HTML reading view with an anchor per chunk (used for DOCX citations)
 *   POST   /api/search                 { query } -> retrieval results only (debugging / evaluation)
 *   POST   /api/chat                   { question, history } -> Server-Sent Events: sources, token, done, error
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, join, normalize, resolve } from 'node:path';
import { ROOT, config } from './config.ts';
import { hasPgvector, migrate, pool } from './db.ts';
import { chatStream, health } from './llm.ts';
import { buildMessages, searchQuery, sourceLabel, type Turn } from './prompt.ts';
import { retrieve, type Source } from './retrieve.ts';
import { ingestFile } from './ingest/ingest.ts';
import { SUPPORTED } from './ingest/parse.ts';

const WEB_DIST = resolve(ROOT, 'web/dist');
const MAX_UPLOAD = 200 * 1024 * 1024;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.map': 'application/json',
  '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

// ------------------------------------------------------------------ helpers

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function readBody(req: IncomingMessage, limit = 1024 * 1024): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Request body too large'), { status: 413 });
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

const readJson = async (req: IncomingMessage) => JSON.parse((await readBody(req)).toString('utf8') || '{}');

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Where the UI should send someone to read a source in context. */
function sourceUrl(s: Source): string {
  if (s.docKind === 'pdf') return `/api/documents/${s.documentId}/file#page=${s.pageStart ?? 1}`;
  return `/api/documents/${s.documentId}/view#c${s.chunkId}`;
}

const publicSource = (s: Source, i: number) => ({
  n: i + 1,
  chunkId: s.chunkId,
  documentId: s.documentId,
  title: s.title,
  filename: s.filename,
  docKind: s.docKind,
  kind: s.kind,
  pageStart: s.pageStart,
  pageEnd: s.pageEnd,
  section: s.section,
  label: sourceLabel(s),
  content: s.content,
  score: Math.round(s.score * 1000) / 1000,
  matchedCodes: s.matchedCodes,
  url: sourceUrl(s),
});

/**
 * One generation at a time. On CPU, parallel generations split the cores and every
 * user waits longer; a queue keeps the first answer fast and tells the others they are waiting.
 */
let generationQueue: Promise<void> = Promise.resolve();
let waiting = 0;
function withGenerationLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = generationQueue.then(fn, fn);
  generationQueue = run.then(() => undefined, () => undefined);
  return run;
}

// ------------------------------------------------------------------ routes

async function handleChat(req: IncomingMessage, res: ServerResponse) {
  const body = await readJson(req);
  const question = String(body.question ?? '').trim();
  const history: Turn[] = Array.isArray(body.history) ? body.history.filter((t: any) => t && (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string') : [];
  if (!question) return json(res, 400, { error: 'question is required' });

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const abort = new AbortController();
  res.on('close', () => abort.abort());

  const t0 = Date.now();
  try {
    const r = await retrieve(searchQuery(question, history));
    send('sources', { sources: r.sources.map(publicSource), codes: r.codes, reranked: r.reranked, timings: r.timings });

    if (waiting > 0) send('status', { message: `Waiting for ${waiting} other question(s) to finish...` });
    waiting++;
    let firstTokenMs = 0;
    const stats = await withGenerationLock(async () => {
      waiting--;
      if (abort.signal.aborted) return {};
      const gen = chatStream(buildMessages(question, r.sources, history), { signal: abort.signal });
      while (true) {
        const { value, done } = await gen.next();
        if (done) return value;
        if (!firstTokenMs) firstTokenMs = Date.now() - t0;
        send('token', { text: value });
      }
    });
    send('done', { timings: { ...r.timings, firstTokenMs, totalMs: Date.now() - t0, ...stats } });
  } catch (e) {
    if (!abort.signal.aborted) send('error', { message: (e as Error).message });
  } finally {
    res.end();
  }
}

async function handleUpload(req: IncomingMessage, res: ServerResponse) {
  const raw = String(req.headers['x-filename'] ?? '');
  const filename = basename(decodeURIComponent(raw)).replace(/[^\w.\- ()]/g, '_');
  if (!filename || !SUPPORTED.includes(extname(filename).toLowerCase())) return json(res, 400, { error: `Supported types: ${SUPPORTED.join(', ')}` });

  const data = await readBody(req, MAX_UPLOAD);
  await mkdir(config.docsDir, { recursive: true });
  const path = join(config.docsDir, filename);
  await writeFile(path, data);

  res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  const log = (message: string) => res.write(JSON.stringify({ message }) + '\n');
  try {
    const r = await ingestFile(path, { force: true, log });
    res.write(JSON.stringify({ done: true, chunks: r.chunks }) + '\n');
  } catch (e) {
    res.write(JSON.stringify({ error: (e as Error).message }) + '\n');
  }
  res.end();
}

async function documentRow(id: number) {
  const { rows } = await pool.query('SELECT * FROM documents WHERE id = $1', [id]);
  return rows[0] as { id: number; filename: string; title: string; kind: string } | undefined;
}

async function handleView(id: number, res: ServerResponse) {
  const doc = await documentRow(id);
  if (!doc) return json(res, 404, { error: 'not found' });
  const { rows } = await pool.query('SELECT id, page_start, section, kind, content FROM chunks WHERE document_id = $1 ORDER BY ord', [id]);
  let lastSection = '';
  const parts = rows.map((c) => {
    const heading = c.section && c.section !== lastSection ? `<h2>${escapeHtml(c.section)}</h2>` : '';
    lastSection = c.section || lastSection;
    const body = c.kind === 'table'
      ? `<table>${(c.content as string).split('\n').map((line) => `<tr>${line.split(' | ').map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('')}</table>`
      : `<p>${escapeHtml(c.content).replace(/\n/g, '<br>')}</p>`;
    return `${heading}<section id="c${c.id}" class="${c.kind}"><span class="pg">${c.page_start ? `p. ${c.page_start}` : ''}</span>${body}</section>`;
  });
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(doc.title)}</title><style>
body{font:15px/1.55 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:24px;color:#1d232b}
h1{font-size:20px}h2{font-size:15px;margin:28px 0 8px;color:#3a4553}
section{padding:6px 10px;border-left:3px solid transparent;position:relative}
section:target{background:#fff6d6;border-left-color:#d9a400}
.pg{position:absolute;right:-60px;top:8px;font-size:12px;color:#8a94a3}
table{border-collapse:collapse;width:100%;font-size:14px}td{border:1px solid #d5dae1;padding:4px 6px;vertical-align:top}
tr:first-child td{font-weight:600;background:#f2f4f7}.figure{font-style:italic;color:#4a5563}
.note{background:#f2f4f7;padding:8px 12px;font-size:13px;margin-bottom:16px}
</style></head><body><h1>${escapeHtml(doc.title)}</h1>
<div class="note">Text view built from the ingested document. <a href="/api/documents/${id}/file">Download the original ${escapeHtml(doc.filename)}</a> for full formatting and images.</div>
${parts.join('\n')}</body></html>`);
}

function serveFile(res: ServerResponse, path: string, inlineName?: string) {
  const type = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
  const headers: Record<string, string | number> = { 'content-type': type, 'content-length': statSync(path).size };
  if (inlineName) headers['content-disposition'] = `inline; filename="${inlineName.replace(/"/g, '')}"`;
  res.writeHead(200, headers);
  createReadStream(path).pipe(res);
}

function serveStatic(pathname: string, res: ServerResponse) {
  if (!existsSync(WEB_DIST)) {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('Web UI not built yet. Run: npm run build:web');
  }
  const target = normalize(join(WEB_DIST, decodeURIComponent(pathname)));
  const file = target.startsWith(WEB_DIST) && existsSync(target) && statSync(target).isFile() ? target : join(WEB_DIST, 'index.html');
  serveFile(res, file);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const p = url.pathname;
  const m = p.match(/^\/api\/documents\/(\d+)(\/file|\/view)?$/);
  try {
    if (p === '/api/health' && req.method === 'GET') {
      let db = false, documents = 0, chunks = 0;
      try {
        const r = await pool.query('SELECT (SELECT count(*) FROM documents)::int AS d, (SELECT count(*) FROM chunks)::int AS c');
        [db, documents, chunks] = [true, r.rows[0].d, r.rows[0].c];
      } catch { /* db down */ }
      return json(res, 200, { db, pgvector: hasPgvector, documents, chunks, models: await health() });
    }
    if (p === '/api/documents' && req.method === 'GET') {
      const { rows } = await pool.query(
        `SELECT d.id, d.filename, d.title, d.kind, d.pages, d.ingested_at, count(c.id)::int AS chunks
           FROM documents d LEFT JOIN chunks c ON c.document_id = d.id GROUP BY d.id ORDER BY d.title`,
      );
      return json(res, 200, rows);
    }
    if (p === '/api/documents' && req.method === 'POST') return await handleUpload(req, res);
    if (m && !m[2] && req.method === 'DELETE') {
      const doc = await documentRow(Number(m[1]));
      if (!doc) return json(res, 404, { error: 'not found' });
      await pool.query('DELETE FROM documents WHERE id = $1', [doc.id]);
      await unlink(join(config.docsDir, doc.filename)).catch(() => {});
      return json(res, 200, { ok: true });
    }
    if (m && m[2] === '/file' && req.method === 'GET') {
      const doc = await documentRow(Number(m[1]));
      const path = doc && join(config.docsDir, doc.filename);
      if (!doc || !path || !existsSync(path)) return json(res, 404, { error: 'file not found' });
      return serveFile(res, path, doc.filename);
    }
    if (m && m[2] === '/view' && req.method === 'GET') return await handleView(Number(m[1]), res);
    if (p === '/api/search' && req.method === 'POST') {
      const { query, k } = await readJson(req);
      const r = await retrieve(String(query ?? ''), Number(k) || undefined);
      return json(res, 200, { ...r, sources: r.sources.map(publicSource) });
    }
    if (p === '/api/chat' && req.method === 'POST') return await handleChat(req, res);
    if (p.startsWith('/api/')) return json(res, 404, { error: 'not found' });
    return serveStatic(p, res);
  } catch (e) {
    const err = e as Error & { status?: number };
    console.error(err);
    if (!res.headersSent) json(res, err.status ?? 500, { error: err.message });
    else res.end();
  }
});

await migrate();
server.listen(config.port, () => {
  console.log(`baremetal-rag listening on http://localhost:${config.port}  (vector search: ${hasPgvector ? 'pgvector' : 'in-memory'})`);
});
