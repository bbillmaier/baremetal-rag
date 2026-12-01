export type Source = {
  n: number;
  chunkId: number;
  documentId: number;
  title: string;
  filename: string;
  docKind: 'pdf' | 'docx';
  kind: 'text' | 'table' | 'figure';
  pageStart: number | null;
  pageEnd: number | null;
  section: string;
  label: string;
  content: string;
  score: number;
  matchedCodes: string[];
  url: string;
};

export type Timings = Record<string, number | undefined>;

export type Health = {
  db: boolean;
  pgvector: boolean;
  documents: number;
  chunks: number;
  models: { chat: boolean; embedding: boolean; reranker: boolean };
};

export type DocumentInfo = { id: number; filename: string; title: string; kind: string; pages: number; chunks: number; ingested_at: string };

export type Turn = { role: 'user' | 'assistant'; content: string };

export type ChatHandlers = {
  onSources: (sources: Source[], codes: string[]) => void;
  onToken: (text: string) => void;
  onStatus: (message: string) => void;
  onDone: (timings: Timings) => void;
  onError: (message: string) => void;
};

export async function getHealth(): Promise<Health> {
  return (await fetch('/api/health')).json();
}

export async function getDocuments(): Promise<DocumentInfo[]> {
  return (await fetch('/api/documents')).json();
}

export async function deleteDocument(id: number): Promise<void> {
  await fetch(`/api/documents/${id}`, { method: 'DELETE' });
}

/** Uploads a file and reports ingestion progress lines as they stream back. */
export async function uploadDocument(file: File, onProgress: (msg: string) => void): Promise<void> {
  const res = await fetch('/api/documents', {
    method: 'POST',
    headers: { 'x-filename': encodeURIComponent(file.name) },
    body: file,
  });
  if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error ?? `Upload failed (${res.status})`);
  for await (const line of lines(res.body)) {
    const msg = JSON.parse(line);
    if (msg.error) throw new Error(msg.error);
    if (msg.message) onProgress(msg.message.trim());
  }
}

/** Sends a question and dispatches the server-sent events. */
export async function askQuestion(question: string, history: Turn[], h: ChatHandlers, signal: AbortSignal): Promise<void> {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question, history }),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`Request failed (${res.status})`);
  let event = 'message';
  for await (const line of lines(res.body)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) {
      const data = JSON.parse(line.slice(5));
      if (event === 'sources') h.onSources(data.sources, data.codes);
      else if (event === 'token') h.onToken(data.text);
      else if (event === 'status') h.onStatus(data.message);
      else if (event === 'done') h.onDone(data.timings);
      else if (event === 'error') h.onError(data.message);
    }
  }
}

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) yield line;
    }
  }
  if (buf.trim()) yield buf.trim();
}
