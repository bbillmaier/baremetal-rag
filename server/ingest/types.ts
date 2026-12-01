export type BlockKind = 'heading' | 'text' | 'table' | 'figure';

export type Block = {
  kind: BlockKind;
  /** Plain text. For tables: rows joined with newlines, cells with " | ". */
  text: string;
  /** 1-based page (PDF) or approximate page from Word's last-rendered page breaks (DOCX). */
  page: number;
  /** Heading level, 1 = most important. */
  level?: number;
  /** Tables only: row/cell structure so the chunker can split by row and repeat the header. */
  rows?: string[][];
};

export type ParsedDoc = {
  title: string;
  pages: number;
  blocks: Block[];
  /** Pages that contain raster images or dense vector drawings (likely diagrams). */
  diagramPages: number[];
  /** Embedded images (DOCX) available for optional diagram description by the vision model. */
  images?: { page: number; name: string; alt: string; data: () => Buffer }[];
};
