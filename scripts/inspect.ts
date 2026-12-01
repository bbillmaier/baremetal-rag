/** Debug helper: prints the parsed blocks of a document.  node scripts/inspect.ts <file> [fromPage] [toPage] */
import { parseFile } from '../server/ingest/parse.ts';
const [file, from = '1', to = '9999'] = process.argv.slice(2);
const t0 = Date.now();
const doc = await parseFile(file);
console.log(`# ${doc.title} — ${doc.pages} pages, ${doc.blocks.length} blocks, ${doc.diagramPages.length} diagram pages, ${Date.now() - t0} ms`);
for (const b of doc.blocks.filter((b) => b.page >= +from && b.page <= +to))
  console.log(`\n[p${b.page} ${b.kind}${b.level ? ' L' + b.level : ''}] ${b.text.slice(0, 700)}`);
