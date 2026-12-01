/**
 * DOCX -> structured blocks. Reads the Office Open XML directly:
 *   word/document.xml   body: paragraphs, tables, drawings
 *   word/styles.xml     style names and outline levels -> heading detection
 *   word/_rels/...      image relationships
 *   docProps/core.xml   title
 *
 * Word files have no fixed pages. Word does save <w:lastRenderedPageBreak/> markers
 * showing where pages broke when the file was last saved, so citations can still say
 * "approx. page N" alongside the section path.
 */
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { readZip } from './zip.ts';
import { parseXml, elements, child, findAll, type XNode } from './xml.ts';
import { prettyName } from './pdf.ts';
import type { Block, ParsedDoc } from './types.ts';

const FIGURE_RE = /^(figure|fig\.)\s*[A-Z]?\d+([-.]\d+)*[a-z]?\s*[.:]/i;
const ADMONITION_RE = /^(NOTE|WARNING|CAUTION|DANGER)S?:?$/i;

type StyleInfo = { name: string; outline?: number; basedOn?: string };

export async function parseDocx(path: string): Promise<ParsedDoc> {
  const zip = readZip(await readFile(path));
  const read = (name: string) => zip.get(name)?.().toString('utf8');

  const docXml = read('word/document.xml');
  if (!docXml) throw new Error('Not a Word document (word/document.xml missing)');

  const styles = parseStyles(read('word/styles.xml'));
  const rels = parseRels(read('word/_rels/document.xml.rels'));
  const coreTitle = /<dc:title>([^<]*)<\/dc:title>/.exec(read('docProps/core.xml') ?? '')?.[1]?.trim();

  const body = findAll(parseXml(docXml), 'w:body')[0];
  const blocks: Block[] = [];
  const images: NonNullable<ParsedDoc['images']> = [];
  const diagramPages = new Set<number>();
  let page = 1;

  const headingLevel = (styleId?: string, pPr?: XNode): number => {
    const direct = pPr && child(pPr, 'w:outlineLvl')?.attrs['w:val'];
    if (direct !== undefined) return Number(direct) + 1;
    let id = styleId;
    for (let depth = 0; id && depth < 5; depth++) {
      const s = styles.get(id);
      if (!s) break;
      if (/^title$/i.test(s.name)) return 1;
      const h = /^heading\s*(\d)/i.exec(s.name);
      if (h) return Number(h[1]);
      if (s.outline !== undefined) return s.outline + 1;
      id = s.basedOn;
    }
    return 0;
  };

  /** Collects text from a paragraph, tracking page breaks and drawings along the way. */
  const paragraphText = (p: XNode): { text: string; drawings: { rid?: string; alt: string }[] } => {
    let text = '';
    const drawings: { rid?: string; alt: string }[] = [];
    const walk = (n: XNode) => {
      for (const c of elements(n)) {
        switch (c.name) {
          case 'w:t': text += c.children.filter((x) => typeof x === 'string').join(''); break;
          case 'w:tab': text += '\t'; break;
          case 'w:br': if (c.attrs['w:type'] === 'page') page++; else text += '\n'; break;
          case 'w:lastRenderedPageBreak': page++; break;
          case 'w:del': case 'w:instrText': case 'w:delText': break; // deleted tracked changes / field codes
          case 'w:drawing': case 'w:pict': case 'w:object': {
            const docPr = findAll(c, 'wp:docPr')[0];
            const blip = findAll(c, 'a:blip')[0] ?? findAll(c, 'v:imagedata')[0];
            drawings.push({
              rid: blip?.attrs['r:embed'] ?? blip?.attrs['r:id'],
              alt: [docPr?.attrs.title, docPr?.attrs.descr].filter(Boolean).join(' - '),
            });
            break;
          }
          default: walk(c);
        }
      }
    };
    walk(p);
    return { text: text.replace(/[ \t]+/g, ' ').trim(), drawings };
  };

  const handleParagraph = (p: XNode) => {
    const pPr = child(p, 'w:pPr');
    const styleId = pPr && child(pPr, 'w:pStyle')?.attrs['w:val'];
    const styleName = (styleId && styles.get(styleId)?.name) ?? '';
    const { text, drawings } = paragraphText(p);

    for (const d of drawings) {
      diagramPages.add(page);
      const target = d.rid && rels.get(d.rid);
      if (target) {
        const name = posix.normalize(posix.join('word', target));
        const data = zip.get(name);
        if (data) images.push({ page, name, alt: d.alt, data });
      }
      if (d.alt) blocks.push({ kind: 'figure', text: `Image: ${d.alt}`, page });
    }
    if (!text) return;

    const level = headingLevel(styleId, pPr);
    if (level > 0 && text.length <= 200) {
      blocks.push({ kind: 'heading', text, page, level });
    } else if (/caption/i.test(styleName) || FIGURE_RE.test(text)) {
      blocks.push({ kind: 'figure', text, page });
    } else if (ADMONITION_RE.test(text)) {
      blocks.push({ kind: 'text', text: text.toUpperCase().replace(/S?:?$/, '') + ':', page });
    } else {
      const isList = !!(pPr && child(pPr, 'w:numPr')) || /list/i.test(styleName);
      const t = isList && !/^(\d+[.)]|[•\-–])\s/.test(text) ? '• ' + text : text;
      // Consecutive body paragraphs on the same page share a block; the chunker splits on newlines.
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'text' && prev.page === page) prev.text += '\n' + t;
      else blocks.push({ kind: 'text', text: t, page });
    }
  };

  const handleTable = (tbl: XNode) => {
    const startPage = page;
    const rows: string[][] = [];
    for (const tr of elements(tbl).filter((e) => e.name === 'w:tr')) {
      const cells = elements(tr)
        .filter((e) => e.name === 'w:tc' || e.name === 'w:sdt')
        .map((tc) => findAll(tc, 'w:p').map((p) => paragraphText(p).text).filter(Boolean).join(' '));
      if (cells.some(Boolean)) rows.push(cells);
    }
    if (!rows.length) return;
    // A single-cell table is usually a boxed note or warning: treat as text.
    if (rows.every((r) => r.length === 1)) {
      blocks.push({ kind: 'text', text: rows.map((r) => r[0]).join('\n'), page: startPage });
      return;
    }
    const prev = blocks[blocks.length - 1];
    const title = prev && prev.kind === 'text' && /^table\s*\d/i.test(prev.text.split('\n').pop() ?? '') ? prev.text.split('\n').pop()! : '';
    if (title) prev.text = prev.text.split('\n').slice(0, -1).join('\n');
    blocks.push({ kind: 'table', page: startPage, rows, text: (title ? title + '\n' : '') + rows.map((r) => r.join(' | ')).join('\n') });
  };

  const walkBody = (n: XNode) => {
    for (const el of elements(n)) {
      if (el.name === 'w:p') handleParagraph(el);
      else if (el.name === 'w:tbl') handleTable(el);
      else if (el.name === 'w:sdt') walkBody(child(el, 'w:sdtContent') ?? el);
    }
  };
  walkBody(body);

  return {
    title: coreTitle || prettyName(path),
    pages: page,
    blocks: blocks.filter((b) => b.text.trim()),
    diagramPages: [...diagramPages],
    images,
  };
}

function parseStyles(xml?: string): Map<string, StyleInfo> {
  const map = new Map<string, StyleInfo>();
  if (!xml) return map;
  for (const s of findAll(parseXml(xml), 'w:style')) {
    const id = s.attrs['w:styleId'];
    if (!id) continue;
    const pPr = child(s, 'w:pPr');
    const outline = pPr && child(pPr, 'w:outlineLvl')?.attrs['w:val'];
    map.set(id, {
      name: child(s, 'w:name')?.attrs['w:val'] ?? id,
      outline: outline !== undefined ? Number(outline) : undefined,
      basedOn: child(s, 'w:basedOn')?.attrs['w:val'],
    });
  }
  return map;
}

function parseRels(xml?: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!xml) return map;
  for (const r of findAll(parseXml(xml), 'Relationship')) map.set(r.attrs.Id, r.attrs.Target);
  return map;
}
