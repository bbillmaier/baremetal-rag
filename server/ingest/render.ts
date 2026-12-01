/**
 * Renders a PDF page to PNG for the vision model. Uses @napi-rs/canvas, which
 * pdfjs-dist lists as an optional dependency. If it is not installed (for example
 * because the package registry does not carry it) rendering returns null and
 * diagram description is skipped; everything else keeps working.
 */
import { readFile } from 'node:fs/promises';

let canvasMod: any | null | undefined;
async function loadCanvas() {
  if (canvasMod === undefined) {
    try {
      canvasMod = await import('@napi-rs/canvas' as string);
    } catch {
      canvasMod = null;
    }
  }
  return canvasMod;
}

export async function canRender(): Promise<boolean> {
  return !!(await loadCanvas());
}

const docCache = new Map<string, Promise<any>>();

export async function renderPdfPage(path: string, pageNo: number, scale = 1.5): Promise<Buffer | null> {
  const canvas = await loadCanvas();
  if (!canvas) return null;
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  if (!docCache.has(path)) {
    docCache.set(path, readFile(path).then((buf) => getDocument({ data: new Uint8Array(buf), verbosity: 0 }).promise));
  }
  const doc = await docCache.get(path)!;
  const page = await doc.getPage(pageNo);
  const viewport = page.getViewport({ scale });
  const c = canvas.createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, canvas: c, viewport }).promise;
  page.cleanup();
  return c.toBuffer('image/png');
}

export function closeRenderCache() {
  for (const p of docCache.values()) p.then((d) => d.destroy()).catch(() => {});
  docCache.clear();
}
