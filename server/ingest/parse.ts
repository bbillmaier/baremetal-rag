import { extname } from 'node:path';
import { parsePdf } from './pdf.ts';
import { parseDocx } from './docx.ts';
import type { ParsedDoc } from './types.ts';

export const SUPPORTED = ['.pdf', '.docx'];

export function parseFile(path: string): Promise<ParsedDoc> {
  const ext = extname(path).toLowerCase();
  if (ext === '.pdf') return parsePdf(path);
  if (ext === '.docx') return parseDocx(path);
  throw new Error(`Unsupported file type: ${ext}`);
}
