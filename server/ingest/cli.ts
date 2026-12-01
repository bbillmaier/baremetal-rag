/**
 *   npm run ingest                         ingest every PDF/DOCX in data/docs (skips unchanged files)
 *   npm run ingest -- path/to/file.pdf     ingest specific files
 *   npm run ingest -- --force              re-ingest even if unchanged
 *   npm run ingest -- --diagrams 20        also describe up to 20 diagrams per document with the vision model
 *   npm run ingest -- --prune              remove documents whose files no longer exist in data/docs
 */
import { readdirSync, statSync } from 'node:fs';
import { extname, join, resolve, basename } from 'node:path';
import { config } from '../config.ts';
import { migrate, pool } from '../db.ts';
import { health } from '../llm.ts';
import { ingestFile } from './ingest.ts';
import { SUPPORTED } from './parse.ts';
import { closeRenderCache } from './render.ts';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const diagramsIdx = args.indexOf('--diagrams');
const describeDiagrams = diagramsIdx >= 0 ? Number(args[diagramsIdx + 1] ?? 10) : 0;
const files = args.filter((a, i) => !a.startsWith('--') && !(diagramsIdx >= 0 && i === diagramsIdx + 1));

const targets = files.length
  ? files.map((f) => resolve(f))
  : readdirSync(config.docsDir)
      .filter((f) => SUPPORTED.includes(extname(f).toLowerCase()) && !f.startsWith('~$'))
      .map((f) => join(config.docsDir, f));

const h = await health();
if (!h.embedding) {
  console.error(`Embedding server is not reachable at ${config.embedUrl}. Start it with: npm run models`);
  process.exit(1);
}
if (describeDiagrams && !h.chat) {
  console.error(`--diagrams needs the chat (vision) server at ${config.chatUrl}. Start it with: npm run models`);
  process.exit(1);
}

await migrate();
const t0 = Date.now();
let total = 0, failed = 0;
for (const file of targets) {
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    console.error(`! not found: ${file}`);
    failed++;
    continue;
  }
  try {
    const r = await ingestFile(file, { force: flag('--force'), describeDiagrams });
    total += r.chunks;
  } catch (e) {
    failed++;
    console.error(`! ${basename(file)}: ${(e as Error).message}`);
  }
}

if (flag('--prune')) {
  const present = new Set(readdirSync(config.docsDir));
  const { rows } = await pool.query('SELECT id, filename FROM documents');
  for (const r of rows)
    if (!present.has(r.filename)) {
      await pool.query('DELETE FROM documents WHERE id = $1', [r.id]);
      console.log(`- ${r.filename}: removed (file no longer present)`);
    }
}

closeRenderCache();
console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)} s: ${total} new chunks, ${failed} failed.`);
await pool.end();
process.exit(failed ? 1 : 0);
