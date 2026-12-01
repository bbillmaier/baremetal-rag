/**
 * Retrieval evaluation: does the right document page come back for each question?
 *
 *   npm run eval                 retrieval metrics only (needs DB + embedding + reranker servers)
 *   npm run eval -- --answers    also generate answers and report latency (needs the chat server; slow)
 *
 * Questions live in eval/questions.json. Each lists acceptable {doc, pages}: "doc" is a substring of
 * the filename, and a hit means a retrieved chunk from that file overlaps one of the pages.
 * Write questions the way technicians actually describe problems, not copied from the manual.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT, config } from '../server/config.ts';
import { migrate, pool } from '../server/db.ts';
import { chatStream } from '../server/llm.ts';
import { buildMessages } from '../server/prompt.ts';
import { retrieve, type Source } from '../server/retrieve.ts';

type Case = { q: string; expect: { doc: string; pages: number[] }[] };
const cases: Case[] = JSON.parse(readFileSync(resolve(ROOT, 'eval/questions.json'), 'utf8'));
const withAnswers = process.argv.includes('--answers');

const isHit = (s: Source, c: Case) =>
  c.expect.some((e) => s.filename.includes(e.doc) && e.pages.some((p) => (s.pageStart ?? -1) <= p && p <= (s.pageEnd ?? s.pageStart ?? -1)));

await migrate();
let hit1 = 0, hitK = 0, mrr = 0;
const latencies: number[] = [];
for (const c of cases) {
  const t = Date.now();
  const r = await retrieve(c.q, config.contextChunks);
  const rank = r.sources.findIndex((s) => isHit(s, c)) + 1;
  if (rank === 1) hit1++;
  if (rank > 0) { hitK++; mrr += 1 / rank; }
  const top = r.sources[0];
  console.log(`${rank ? `#${rank}` : 'MISS'}\t${Date.now() - t} ms\t${c.q}`);
  if (!rank && top) console.log(`\t  top: ${top.filename} p.${top.pageStart} — ${top.content.slice(0, 90).replace(/\n/g, ' ')}`);

  if (withAnswers) {
    const t0 = Date.now();
    let first = 0, text = '';
    for await (const tok of chatStream(buildMessages(c.q, r.sources, []))) {
      if (!first) first = Date.now() - t0;
      text += tok;
    }
    latencies.push(first);
    console.log(`\t  first token ${(first / 1000).toFixed(1)} s, total ${((Date.now() - t0) / 1000).toFixed(1)} s\n\t  ${text.replace(/\n/g, '\n\t  ')}\n`);
  }
}
const n = cases.length;
console.log(`\n${n} questions | hit@1 ${(100 * hit1 / n).toFixed(0)}% | hit@${config.contextChunks} ${(100 * hitK / n).toFixed(0)}% | MRR ${(mrr / n).toFixed(2)}`);
if (latencies.length) console.log(`median time to first token: ${(latencies.sort((a, b) => a - b)[Math.floor(latencies.length / 2)] / 1000).toFixed(1)} s`);
await pool.end();
