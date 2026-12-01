/**
 * PDF -> structured blocks using pdfjs-dist text positions.
 *
 * Maintenance manuals are full of layouts that naive text extraction mangles:
 * two-column prose, troubleshooting tables, running headers/footers and figure
 * captions. This module rebuilds reading order from glyph coordinates:
 *
 *   text items -> lines -> segments (split at wide gaps) -> column-aware ordering
 *              -> headings / prose / tables (columns inferred from x positions) / figure captions
 */
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Block, ParsedDoc } from './types.ts';

type Seg = { x0: number; x1: number; size: number; text: string; bold: boolean; leadBold: boolean };
type Line = { y: number; size: number; segs: Seg[] };
type PageLines = { page: number; width: number; height: number; lines: Line[]; hasBold: boolean };

// Requires "Figure 10-52." / "Figure 3:" so prose like "Figure 10-52 lists..." is not mistaken for a caption.
const FIGURE_RE = /^(figure|fig\.)\s*[A-Z]?\d+([-.]\d+)*[a-z]?\s*[.:]\s/i;
const ADMONITION_RE = /^(NOTE|WARNING|CAUTION|DANGER)S?:?$/i;
const isAllCaps = (t: string) => /[A-Z]{3}/.test(t) && t === t.toUpperCase();
const LIST_MARKER_RE =/^(\(?\d{1,2}[.)]|\(?[a-z][.)]|[•\-–▪●])$/;
const TABLE_TITLE_RE = /^table\s*[A-Z]?\d+([-.]\d+)*\b/i;

export async function parsePdf(path: string): Promise<ParsedDoc> {
  const data = new Uint8Array(await readFile(path));
  const task = getDocument({ data, verbosity: 0, fontExtraProperties: true });
  const doc = await task.promise;

  const pages: PageLines[] = [];
  const diagramPages: number[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const [, , width, height] = page.view;
    // The operator list loads fonts into commonObjs, which lets us read real font names (for bold).
    const ops = await page.getOperatorList();
    if (hasDiagram(ops)) diagramPages.push(p);
    const tc = await page.getTextContent();
    const boldFonts = new Set<string>();
    const checked = new Set<string>();
    for (const it of tc.items as any[]) {
      if (!it.fontName || checked.has(it.fontName)) continue;
      checked.add(it.fontName);
      try {
        const font = page.commonObjs.get(it.fontName);
        if (font?.bold || /bold|black|heavy|semibold|demi/i.test(String(font?.name ?? ''))) boldFonts.add(it.fontName);
      } catch { /* font not resolved: treat as regular */ }
    }
    pages.push({ page: p, width, height, lines: buildLines(tc.items as any[], boldFonts), hasBold: boldFonts.size > 0 });
    page.cleanup();
  }

  removeRunningHeaders(pages);
  const bodySize = dominantSize(pages);
  const headingSizes = collectHeadingSizes(pages, bodySize);

  const blocks: Block[] = [];
  for (const pg of pages) {
    const ordered = orderByColumns(pg);
    blocks.push(...linesToBlocks(ordered, pg.page, headingSizes, pg.hasBold));
  }
  demoteRepeatedHeadings(blocks);

  const meta = (await doc.getMetadata().catch(() => null)) as any;
  const metaTitle = String(meta?.info?.Title ?? '').trim();
  await task.destroy();

  return {
    title: metaTitle.length >= 8 && !/^(untitled|microsoft word|cover)/i.test(metaTitle) ? metaTitle : prettyName(path),
    pages: pages.length,
    blocks,
    diagramPages,
  };
}

export const prettyName = (path: string) => basename(path).replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ');

// ------------------------------------------------------------------ lines & segments

function buildLines(items: any[], boldFonts: Set<string>): Line[] {
  const glyphs = items
    .filter((it) => typeof it.str === 'string' && it.str.trim() !== '')
    .map((it) => {
      const [a, b, c, d, e, f] = it.transform as number[];
      const size = Math.hypot(c, d) || Math.hypot(a, b) || it.height || 10;
      return { x: e, y: f, w: it.width as number, size, str: it.str as string, bold: boldFonts.has(it.fontName) };
    })
    .sort((p, q) => q.y - p.y || p.x - q.x);

  const lines: { y: number; size: number; items: typeof glyphs }[] = [];
  for (const g of glyphs) {
    const line = lines.find((l) => Math.abs(l.y - g.y) <= Math.min(l.size, g.size) * 0.45);
    if (line) {
      line.items.push(g);
      line.size = Math.max(line.size, g.size);
    } else lines.push({ y: g.y, size: g.size, items: [g] });
  }

  return lines
    .sort((p, q) => q.y - p.y)
    .map((l) => {
      l.items.sort((p, q) => p.x - q.x);
      const segs: Seg[] = [];
      for (const it of l.items) {
        const last = segs[segs.length - 1];
        const gap = last ? it.x - last.x1 : Infinity;
        if (last && gap < it.size * 0.9) {
          const needsSpace = gap > it.size * 0.12 && !last.text.endsWith(' ') && !it.str.startsWith(' ');
          last.text += (needsSpace ? ' ' : '') + it.str;
          last.x1 = Math.max(last.x1, it.x + it.w);
          last.size = Math.max(last.size, it.size);
          last.bold &&= it.bold;
        } else {
          segs.push({ x0: it.x, x1: it.x + it.w, size: it.size, text: it.str, bold: it.bold, leadBold: it.bold });
        }
      }
      for (const s of segs) s.text = s.text.replace(/\s+/g, ' ').trim();
      return { y: l.y, size: l.size, segs: segs.filter((s) => s.text) };
    })
    .filter((l) => l.segs.length);
}

const lineText = (l: Line) => l.segs.map((s) => s.text).join(' ');

/** Drops lines that repeat near the top/bottom of many pages (running headers, footers, page numbers). */
function removeRunningHeaders(pages: PageLines[]) {
  if (pages.length < 4) return;
  const key = (l: Line) => lineText(l).replace(/\d+/g, '#').toLowerCase();
  const inMargin = (l: Line, pg: PageLines) => l.y > pg.height * 0.9 || l.y < pg.height * 0.08;
  const counts = new Map<string, number>();
  for (const pg of pages) {
    const seen = new Set<string>();
    for (const l of pg.lines) if (inMargin(l, pg)) seen.add(key(l));
    for (const k of seen) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const threshold = Math.max(3, pages.length * 0.25);
  for (const pg of pages) {
    pg.lines = pg.lines.filter((l) => {
      if (!inMargin(l, pg)) return true;
      const t = lineText(l);
      if (/^[#\-–\s]*$/.test(key(l)) || /^(page\s*)?[A-Z]?-?\d+([-–]\d+)*$/i.test(t)) return false; // bare page numbers
      return (counts.get(key(l)) ?? 0) < threshold;
    });
  }
}

/** Most common font size, weighted by characters: the body text size. */
function dominantSize(pages: PageLines[]): number {
  const hist = new Map<number, number>();
  for (const pg of pages)
    for (const l of pg.lines)
      for (const s of l.segs) {
        const k = Math.round(s.size * 2) / 2;
        hist.set(k, (hist.get(k) ?? 0) + s.text.length);
      }
  let best = 10, bestN = -1;
  for (const [k, n] of hist) if (n > bestN) [best, bestN] = [k, n];
  return best;
}

/** Distinct font sizes noticeably larger than body text, largest first -> heading levels. */
function collectHeadingSizes(pages: PageLines[], body: number): number[] {
  const sizes = new Map<number, number>();
  for (const pg of pages)
    for (const l of pg.lines)
      if (l.segs.length === 1 && l.size >= body * 1.15) {
        const k = Math.round(l.size);
        sizes.set(k, (sizes.get(k) ?? 0) + 1);
      }
  return [...sizes.keys()].sort((a, b) => b - a).slice(0, 4);
}

// ------------------------------------------------------------------ reading order

/**
 * Detects two-column pages and reorders lines as: full-width lines in place,
 * and between them, all left-column lines followed by all right-column lines.
 */
function orderByColumns(pg: PageLines): Line[] {
  const mid = pg.width / 2;
  const gutter = pg.width * 0.04;
  let colChars = 0, total = 0;
  for (const l of pg.lines)
    for (const s of l.segs) {
      total += s.text.length;
      const w = s.x1 - s.x0;
      const inOneHalf = s.x1 < mid + gutter || s.x0 > mid - gutter;
      if (inOneHalf && w > pg.width * 0.28 && w < pg.width * 0.52) colChars += s.text.length;
    }
  if (total === 0 || colChars / total < 0.45) return pg.lines;

  const out: Line[] = [];
  let left: Line[] = [], right: Line[] = [];
  const flush = () => {
    out.push(...left, ...right);
    left = [];
    right = [];
  };
  for (const l of pg.lines) {
    const spanning = l.segs.some((s) => s.x0 < mid - gutter && s.x1 > mid + gutter);
    if (spanning) {
      flush();
      out.push(l);
      continue;
    }
    const L = l.segs.filter((s) => s.x0 < mid);
    const R = l.segs.filter((s) => s.x0 >= mid);
    if (L.length) left.push({ ...l, segs: L });
    if (R.length) right.push({ ...l, segs: R });
  }
  flush();
  return out;
}

// ------------------------------------------------------------------ blocks

function linesToBlocks(lines: Line[], page: number, headingSizes: number[], pageHasBold: boolean): Block[] {
  const blocks: Block[] = [];
  const multi = lines.map((l) => l.segs.length >= 2);

  // Find table regions: clusters of >= 3 multi-segment lines with at most 3 single lines between them.
  const inTable = new Array(lines.length).fill(false);
  for (let i = 0; i < lines.length; ) {
    if (!multi[i]) { i++; continue; }
    let j = i, last = i, count = 1;
    while (j + 1 < lines.length && j + 1 - last <= 4) {
      j++;
      if (multi[j]) { last = j; count++; }
    }
    if (count >= 3) for (let k = i; k <= last; k++) inTable[k] = true;
    i = last + 1;
  }

  let para: string[] = [];
  const flushPara = () => {
    const text = joinLines(para);
    if (text) blocks.push({ kind: 'text', text, page });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const text = lineText(l);

    if (inTable[i]) {
      flushPara();
      let j = i;
      while (j + 1 < lines.length && inTable[j + 1]) j++;
      const rows = buildTable(lines.slice(i, j + 1));
      // "1. | Low compression." style output is a numbered/bulleted list, not a table.
      if (rows.length && rows.every((r) => !r[0] || LIST_MARKER_RE.test(r[0]))) {
        para.push(...rows.map((r) => r.filter(Boolean).join(' ')));
        i = j;
        continue;
      }
      // A preceding "Table 3-1. Title" line becomes part of the table's text.
      const prev = blocks[blocks.length - 1];
      const title = prev && prev.kind === 'text' && TABLE_TITLE_RE.test(prev.text) ? blocks.pop()!.text : '';
      blocks.push({ kind: 'table', page, rows, text: (title ? title + '\n' : '') + rows.map((r) => r.join(' | ')).join('\n') });
      i = j;
      continue;
    }

    // Where the page uses bold fonts, real captions start in bold; prose that cites a figure does not.
    if (FIGURE_RE.test(text) && (!pageHasBold || l.segs[0].leadBold)) {
      flushPara();
      // Captions sometimes wrap onto a second short line of the same size.
      let caption = text;
      const next = lines[i + 1];
      if (next && !inTable[i + 1] && next.segs.length === 1 && Math.abs(next.size - l.size) < 0.5 && lineText(next).length < 80 && !/[.:]$/.test(text)) {
        caption += ' ' + lineText(next);
        i++;
      }
      blocks.push({ kind: 'figure', text: caption, page });
      continue;
    }

    // Safety callouts stay attached to the text they introduce instead of becoming headings.
    if (ADMONITION_RE.test(text)) {
      flushPara();
      para.push(text.toUpperCase().replace(/S$/, '') + ':');
      continue;
    }

    // An all-caps line continuing an all-caps item ("5. EXCESSIVE EXHAUST SMOKE ... / TEMPERATURE 190°F").
    const lastPara = para[para.length - 1];
    if (lastPara && isAllCaps(lastPara) && isAllCaps(text) && !/[.:]$/.test(lastPara)) {
      para[para.length - 1] += ' ' + text;
      continue;
    }

    const level = headingSizes.indexOf(Math.round(l.size)) + 1;
    if (level > 0 && l.segs.length === 1 && text.length <= 120 && /[A-Za-z]{3}/.test(text) && !/[.,;]$/.test(text)) {
      flushPara();
      // Merge a heading that wraps across two lines of the same size.
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'heading' && prev.level === level && prev.page === page && prev.text.length < 80) prev.text += ' ' + text;
      else blocks.push({ kind: 'heading', text, page, level });
      continue;
    }

    // A bold body-size line on its own ("Engine Troubleshooting") is a lower-level heading.
    if (l.segs.length === 1 && l.segs[0].bold && text.length <= 90 && /[A-Za-z]{3}/.test(text) && !/[.,;:]$/.test(text) && !LIST_MARKER_RE.test(text.split(' ')[0])) {
      flushPara();
      blocks.push({ kind: 'heading', text, page, level: headingSizes.length + 1 });
      continue;
    }

    para.push(text);
  }
  flushPara();
  return blocks;
}

/**
 * Bold labels that recur on many pages ("MALFUNCTION", "CORRECTIVE ACTION") are table
 * column headers, not sections. Removing them keeps section paths meaningful.
 */
function demoteRepeatedHeadings(blocks: Block[]) {
  const counts = new Map<string, number>();
  for (const b of blocks) if (b.kind === 'heading') counts.set(b.text.toLowerCase(), (counts.get(b.text.toLowerCase()) ?? 0) + 1);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === 'heading' && (b.level ?? 9) > 2 && (counts.get(b.text.toLowerCase()) ?? 0) >= 4) blocks.splice(i, 1);
  }
}

/** Joins wrapped prose lines, repairing hyphenation ("main-\ntenance" -> "maintenance"). */
function joinLines(lines: string[]): string {
  let out = '';
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;
    if (/[a-z]-$/.test(out) && /^[a-z]/.test(t)) out = out.slice(0, -1) + t;
    else if (out && /^(\(?\d{1,2}[.)]|[•▪●]|[a-z]\.)\s/.test(t)) out += '\n' + t; // keep list items on their own lines
    else out += (out ? ' ' : '') + t;
  }
  return out;
}

/**
 * Rebuilds rows/cells from positioned segments. Column starts are clustered from
 * every multi-segment line; a line with nothing in the first column is treated as
 * wrapped text continuing the row above (common in troubleshooting tables).
 */
function buildTable(lines: Line[]): string[][] {
  const starts: number[] = [];
  const tol = Math.max(...lines.map((l) => l.size)) * 1.5;
  for (const l of lines)
    if (l.segs.length >= 2)
      for (const s of l.segs) if (!starts.some((x) => Math.abs(x - s.x0) < tol)) starts.push(s.x0);
  starts.sort((a, b) => a - b);

  const colOf = (x: number) => {
    let c = 0;
    for (let k = 0; k < starts.length; k++) if (starts[k] <= x + tol) c = k;
    return c;
  };

  const rows: string[][] = [];
  for (const l of lines) {
    const cells: string[] = new Array(starts.length).fill('');
    for (const s of l.segs) {
      const c = colOf(s.x0);
      cells[c] = cells[c] ? cells[c] + ' ' + s.text : s.text;
    }
    const current = rows[rows.length - 1];
    if (current && !cells[0]) {
      cells.forEach((t, c) => { if (t) current[c] = current[c] ? current[c] + ' ' + t : t; });
    } else rows.push(cells);
  }
  // Drop columns that ended up empty everywhere.
  const keep = starts.map((_, c) => rows.some((r) => r[c]));
  return rows.map((r) => r.filter((_, c) => keep[c]));
}

// ------------------------------------------------------------------ diagrams

function hasDiagram(ops: { fnArray: number[] }): boolean {
  let paths = 0;
  for (const fn of ops.fnArray) {
    if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject) return true;
    if (fn === OPS.constructPath) paths++;
  }
  // Ruled tables draw a few dozen paths; line-art illustrations draw hundreds.
  return paths > 250;
}
