/**
 * Blocks -> retrieval chunks.
 *
 * Sizing is driven by the CPU budget: every retrieved chunk is read by the LLM on
 * each question, and prompt processing is the slow part on CPU. Chunks target
 * ~220 words (~300 tokens) so 5 sources fit in ~1.5k tokens.
 *
 * Rules:
 *  - chunks never cross a section heading (the section path is stored with each chunk)
 *  - prose splits at list items / line breaks first, then sentences
 *  - tables split by rows, and every piece repeats the table title and header row
 *  - figure captions become their own small chunks pointing at the diagram's page
 */
import { extractCodes } from './codes.ts';
import type { Block } from './types.ts';

export type Chunk = {
  ord: number;
  pageStart: number;
  pageEnd: number;
  section: string;
  kind: 'text' | 'table' | 'figure';
  content: string;
  codes: string[];
};

const TARGET_WORDS = 220;
const MAX_WORDS = 320;
const MIN_WORDS = 40;

/**
 * Hard ceiling in characters. Word counts alone are not enough: part-number lists and
 * garbled tables tokenize at ~2 chars/token, so 320 "words" can exceed the embedding
 * model's batch. 2400 chars stays well under 2048 tokens even for dense text.
 */
const MAX_CHARS = 2400;

const words = (s: string) => (s.match(/\S+/g) ?? []).length;

/** Last-resort split for any piece over MAX_WORDS / MAX_CHARS: break at line ends, else at word boundaries. */
function hardSplit(text: string): string[] {
  if (!text) return [];
  if (text.length <= MAX_CHARS && words(text) <= MAX_WORDS) return [text];
  const out: string[] = [];
  let cur = '';
  for (const token of text.split(/(?<=\n)|(?<= )/)) {
    if (cur && (cur.length + token.length > MAX_CHARS || words(cur + token) > MAX_WORDS)) {
      out.push(cur.trim());
      cur = '';
    }
    // A single token longer than the limit (no spaces at all) is cut by characters.
    for (let t = token; t.length > 0; t = t.slice(MAX_CHARS)) {
      if (t.length > MAX_CHARS) out.push(t.slice(0, MAX_CHARS));
      else { cur += t; break; }
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function chunkBlocks(blocks: Block[], diagramPages: Set<number>): Chunk[] {
  const chunks: Chunk[] = [];
  const headings: { level: number; text: string }[] = [];
  const section = () => headings.map((h) => h.text).join(' > ');

  let buf: string[] = [];
  let bufWords = 0;
  let bufStart = 0, bufEnd = 0;

  const emit = (kind: Chunk['kind'], content: string, pageStart: number, pageEnd: number) => {
    for (const piece of hardSplit(content.trim())) {
      chunks.push({ ord: chunks.length, pageStart, pageEnd, section: section(), kind, content: piece, codes: extractCodes(section() + '\n' + piece) });
    }
  };

  const flush = () => {
    if (!buf.length) return;
    const prev = chunks[chunks.length - 1];
    // Fold a tiny tail into the previous text chunk of the same section instead of emitting a fragment.
    if (bufWords < MIN_WORDS && prev && prev.kind === 'text' && prev.section === section() && words(prev.content) + bufWords <= MAX_WORDS) {
      prev.content += '\n' + buf.join('\n');
      prev.pageEnd = bufEnd;
      prev.codes = extractCodes(prev.section + '\n' + prev.content);
    } else emit('text', buf.join('\n'), bufStart, bufEnd);
    buf = [];
    bufWords = 0;
  };

  const addUnit = (unit: string, page: number) => {
    const w = words(unit);
    if (bufWords && bufWords + w > MAX_WORDS) flush();
    if (!buf.length) bufStart = page;
    buf.push(unit);
    bufWords += w;
    bufEnd = page;
    if (bufWords >= TARGET_WORDS) flush();
  };

  for (const b of blocks) {
    switch (b.kind) {
      case 'heading': {
        flush();
        const level = b.level ?? 9;
        while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
        headings.push({ level, text: b.text });
        break;
      }
      case 'text':
        for (const unit of splitProse(b.text)) addUnit(unit, b.page);
        break;
      case 'table': {
        flush();
        for (const piece of splitTable(b)) emit('table', piece, b.page, b.page);
        break;
      }
      case 'figure': {
        flush();
        const note = diagramPages.has(b.page) ? `\n[Diagram on page ${b.page}]` : '';
        emit('figure', b.text + note, b.page, b.page);
        break;
      }
    }
  }
  flush();
  return chunks;
}

/** Splits prose into units no longer than MAX_WORDS: line breaks first, then sentences. */
function splitProse(text: string): string[] {
  const units: string[] = [];
  for (const line of text.split('\n')) {
    if (words(line) <= MAX_WORDS) {
      if (line.trim()) units.push(line.trim());
      continue;
    }
    let cur = '';
    for (const sentence of line.split(/(?<=[.!?])\s+(?=[A-Z0-9“"(])/)) {
      if (cur && words(cur) + words(sentence) > TARGET_WORDS) {
        units.push(cur);
        cur = '';
      }
      cur += (cur ? ' ' : '') + sentence;
    }
    if (cur) units.push(cur);
  }
  return units;
}

/** Splits a large table by rows, repeating the title line and header row on each piece. */
function splitTable(b: Block): string[] {
  if (words(b.text) <= MAX_WORDS || !b.rows || b.rows.length < 3) return [b.text];
  const lines = b.text.split('\n');
  const title = lines.length > b.rows.length ? lines[0] : '';
  const header = b.rows[0].join(' | ');
  const prefix = (title ? title + '\n' : '') + header;
  const pieces: string[] = [];
  let cur: string[] = [];
  let curWords = words(prefix);
  for (const row of b.rows.slice(1)) {
    const r = row.join(' | ');
    if (cur.length && curWords + words(r) > MAX_WORDS) {
      pieces.push(prefix + '\n' + cur.join('\n'));
      cur = [];
      curWords = words(prefix);
    }
    cur.push(r);
    curWords += words(r);
  }
  if (cur.length) pieces.push(prefix + '\n' + cur.join('\n'));
  return pieces;
}
