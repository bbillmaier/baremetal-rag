/**
 * Extracts identifier-like tokens (fault codes, model and part numbers) from text.
 * Embedding models are weak at exact strings such as "P0420" or "SPN 3251 FMI 0";
 * storing these tokens separately lets retrieval give exact matches a strong boost.
 *
 * Normalization: uppercase, hyphens/spaces removed ("e-04" -> "E04").
 */
const norm = (s: string) => s.toUpperCase().replace(/[\s-]+/g, '');

export function extractCodes(text: string): string[] {
  const out = new Set<string>();
  const T = text.toUpperCase();

  // OBD-II diagnostic trouble codes.
  for (const m of T.matchAll(/\b[PBCU][0-3][0-9A-F]{3}\b/g)) out.add(m[0]);

  // SAE J1939 (heavy equipment / trucks): SPN and FMI numbers.
  for (const m of T.matchAll(/\bSPN\s*[:#]?\s*(\d{1,6})\b/g)) out.add('SPN' + m[1]);
  for (const m of T.matchAll(/\bFMI\s*[:#]?\s*(\d{1,2})\b/g)) out.add('FMI' + m[1]);

  // "fault code 23", "error code E-04", "DTC 1234", "blink code 12", "code #7".
  for (const m of T.matchAll(/\b(?:CODE|DTC|ERROR|FAULT)S?\s*(?:NO\.?|NUMBER|#)?\s*([A-Z]{0,3}-?\d{1,5}[A-Z]?)\b/g)) out.add(norm(m[1]));

  // Mixed letter+digit identifiers: E04, M1045A2, 12V-3A, 3251-0.
  for (const m of T.matchAll(/\b[A-Z0-9]+(?:-[A-Z0-9]+)*\b/g)) {
    const tok = m[0];
    if (tok.length < 3 || tok.length > 20) continue;
    if (!/\d/.test(tok) || !/[A-Z]/.test(tok)) continue;
    if (/^\d+(ST|ND|RD|TH|X\d+)$/.test(tok)) continue; // 3RD, 4X4
    out.add(norm(tok));
  }
  return [...out];
}
