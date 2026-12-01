import { useEffect, useRef, useState } from 'react';
import { askQuestion, deleteDocument, getDocuments, getHealth, uploadDocument, type DocumentInfo, type Health, type Source, type Timings, type Turn } from './api.ts';
import { Answer } from './Answer.tsx';

type Message = {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  sources?: Source[];
  codes?: string[];
  status?: string;
  timings?: Timings;
  error?: string;
  pending?: boolean;
};

const EXAMPLES = [
  'Engine cranks but will not start. What should I check?',
  'Engine fails to crank at all',
  'Excessive exhaust smoke after the engine warms up',
  'How do I do a differential compression test?',
];

let nextId = 1;

export function App() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [viewer, setViewer] = useState<Source | null>(null);
  const [showDocs, setShowDocs] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const load = () => getHealth().then(setHealth).catch(() => setHealth(null));
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => endRef.current?.scrollIntoView({ block: 'end' }), [messages]);

  const update = (id: number, patch: (m: Message) => Partial<Message>) =>
    setMessages((ms) => ms.map((m) => (m.id === id ? { ...m, ...patch(m) } : m)));

  async function send(question: string) {
    question = question.trim();
    if (!question || busy) return;
    const history: Turn[] = messages.filter((m) => !m.error && m.content).map((m) => ({ role: m.role, content: m.content }));
    const userMsg: Message = { id: nextId++, role: 'user', content: question };
    const botMsg: Message = { id: nextId++, role: 'assistant', content: '', pending: true, status: 'Searching documents...' };
    setMessages((ms) => [...ms, userMsg, botMsg]);
    setInput('');
    setBusy(true);
    const abort = new AbortController();
    abortRef.current = abort;
    const started = Date.now();
    try {
      await askQuestion(question, history, {
        onSources: (sources, codes) => update(botMsg.id, () => ({ sources, codes, status: sources.length ? 'Reading sources...' : 'No matching sources found.' })),
        onStatus: (status) => update(botMsg.id, () => ({ status })),
        onToken: (t) => update(botMsg.id, (m) => ({ content: m.content + t, status: undefined })),
        onDone: (timings) => update(botMsg.id, () => ({ timings, pending: false, status: undefined })),
        onError: (error) => update(botMsg.id, () => ({ error, pending: false, status: undefined })),
      }, abort.signal);
    } catch (e) {
      if (abort.signal.aborted) update(botMsg.id, (m) => ({ pending: false, status: undefined, content: m.content + (m.content ? '\n\n' : '') + '_Stopped._', timings: { totalMs: Date.now() - started } }));
      else update(botMsg.id, () => ({ error: (e as Error).message, pending: false, status: undefined }));
    } finally {
      setBusy(false);
      abortRef.current = null;
    }
  }

  const modelsOk = health && health.db && health.models.chat && health.models.embedding;

  return (
    <div className={`app ${viewer ? 'with-viewer' : ''}`}>
      <header>
        <div className="brand">
          <span className="logo">⚙</span> Maintenance Assistant
        </div>
        <div className="status">
          <StatusDot ok={!!health?.db} label="Database" />
          <StatusDot ok={!!health?.models.embedding} label="Search" />
          <StatusDot ok={!!health?.models.reranker} label="Reranker" />
          <StatusDot ok={!!health?.models.chat} label="LLM" />
          <button className="ghost" onClick={() => setShowDocs(true)}>
            Documents{health ? ` (${health.documents})` : ''}
          </button>
          {messages.length > 0 && (
            <button className="ghost" onClick={() => { setMessages([]); setViewer(null); }} disabled={busy}>
              New chat
            </button>
          )}
        </div>
      </header>

      <main>
        <section className="chat">
          <div className="thread">
            {messages.length === 0 && (
              <div className="empty">
                <h1>Describe the problem or enter a fault code</h1>
                <p>Answers come only from your maintenance documents, with links to the exact page.</p>
                {health && !modelsOk && (
                  <p className="warn">Some services are offline. Start the model servers with <code>npm run models</code>.</p>
                )}
                <div className="examples">
                  {EXAMPLES.map((q) => (
                    <button key={q} onClick={() => send(q)}>{q}</button>
                  ))}
                </div>
              </div>
            )}
            {messages.map((m) =>
              m.role === 'user' ? (
                <div key={m.id} className="msg user"><div className="bubble">{m.content}</div></div>
              ) : (
                <div key={m.id} className="msg assistant">
                  {m.status && <div className="status-line"><span className="spinner" />{m.status}</div>}
                  {m.content && <Answer text={m.content} sourceCount={m.sources?.length ?? 0} onCite={(n) => m.sources && setViewer(m.sources[n - 1])} />}
                  {m.error && <div className="error">Error: {m.error}</div>}
                  {m.sources && m.sources.length > 0 && (
                    <div className="sources">
                      <div className="sources-title">Sources</div>
                      {m.sources.map((s) => (
                        <SourceCard key={s.chunkId} s={s} active={viewer?.chunkId === s.chunkId} onOpen={() => setViewer(s)} />
                      ))}
                    </div>
                  )}
                  {m.timings && !m.pending && <TimingLine t={m.timings} />}
                </div>
              ),
            )}
            <div ref={endRef} />
          </div>

          <form className="composer" onSubmit={(e) => { e.preventDefault(); send(input); }}>
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(input); } }}
              placeholder="e.g. Engine cranks slowly in cold weather, or fault code P0420"
              rows={2}
            />
            {busy ? (
              <button type="button" className="stop" onClick={() => abortRef.current?.abort()}>Stop</button>
            ) : (
              <button type="submit" disabled={!input.trim()}>Ask</button>
            )}
          </form>
        </section>

        {viewer && <SourceViewer s={viewer} onClose={() => setViewer(null)} />}
      </main>

      {showDocs && <DocumentsPanel onClose={() => { setShowDocs(false); getHealth().then(setHealth).catch(() => {}); }} />}
    </div>
  );
}

function StatusDot({ ok, label }: { ok: boolean; label: string }) {
  return <span className={`dot ${ok ? 'ok' : 'bad'}`} title={`${label}: ${ok ? 'online' : 'offline'}`}>{label}</span>;
}

function pageText(s: Source) {
  if (s.pageStart == null) return '';
  const p = s.pageEnd && s.pageEnd !== s.pageStart ? `pp. ${s.pageStart}–${s.pageEnd}` : `p. ${s.pageStart}`;
  return s.docKind === 'docx' ? `≈ ${p}` : p;
}

function SourceCard({ s, active, onOpen }: { s: Source; active: boolean; onOpen: () => void }) {
  return (
    <button className={`source ${active ? 'active' : ''}`} onClick={onOpen}>
      <span className="n">{s.n}</span>
      <span className="meta">
        <span className="doc">{s.title} <span className="page">{pageText(s)}</span></span>
        {s.section && <span className="section">{s.section}</span>}
        <span className="snippet">{s.content.slice(0, 160)}{s.content.length > 160 ? '…' : ''}</span>
      </span>
      {s.kind !== 'text' && <span className={`tag ${s.kind}`}>{s.kind}</span>}
    </button>
  );
}

function SourceViewer({ s, onClose }: { s: Source; onClose: () => void }) {
  const [mode, setMode] = useState<'document' | 'excerpt'>('document');
  return (
    <aside className="viewer">
      <div className="viewer-head">
        <div>
          <div className="doc">[{s.n}] {s.title}</div>
          <div className="sub">{[pageText(s), s.section].filter(Boolean).join(' · ')}</div>
        </div>
        <div className="viewer-actions">
          <button className={mode === 'document' ? 'on' : ''} onClick={() => setMode('document')}>Document</button>
          <button className={mode === 'excerpt' ? 'on' : ''} onClick={() => setMode('excerpt')}>Excerpt</button>
          <a href={s.url} target="_blank" rel="noreferrer">Open ↗</a>
          <button className="close" onClick={onClose} aria-label="Close">×</button>
        </div>
      </div>
      {mode === 'document' ? (
        // key forces a reload so the PDF viewer jumps to the new page.
        <iframe key={s.url} src={s.url} title={s.title} />
      ) : (
        <pre className="excerpt">{s.content}</pre>
      )}
    </aside>
  );
}

function TimingLine({ t }: { t: Timings }) {
  const sec = (ms?: number) => (ms == null ? '–' : `${(ms / 1000).toFixed(1)} s`);
  const tps = t.completionTokens && t.genMs ? ` · ${(t.completionTokens / (t.genMs / 1000)).toFixed(1)} tok/s` : '';
  return (
    <div className="timing" title={JSON.stringify(t)}>
      first word {sec(t.firstTokenMs)} · total {sec(t.totalMs)}
      {t.promptTokens ? ` · ${t.promptTokens} prompt tokens` : ''}
      {tps}
    </div>
  );
}

function DocumentsPanel({ onClose }: { onClose: () => void }) {
  const [docs, setDocs] = useState<DocumentInfo[] | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const refresh = () => getDocuments().then(setDocs).catch(() => setDocs([]));
  useEffect(() => { refresh(); }, []);

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setUploading(true);
    for (const f of Array.from(files)) {
      setLog((l) => [...l, `Uploading ${f.name}...`]);
      try {
        await uploadDocument(f, (msg) => setLog((l) => [...l, msg]));
        setLog((l) => [...l, `✓ ${f.name} ready`]);
      } catch (e) {
        setLog((l) => [...l, `✗ ${f.name}: ${(e as Error).message}`]);
      }
      refresh();
    }
    setUploading(false);
    if (fileRef.current) fileRef.current.value = '';
  }

  return (
    <div className="overlay" onClick={onClose}>
      <div className="panel" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h2>Documents</h2>
          <button className="close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <label className={`upload ${uploading ? 'busy' : ''}`}>
          <input ref={fileRef} type="file" accept=".pdf,.docx" multiple disabled={uploading} onChange={(e) => upload(e.target.files)} />
          {uploading ? 'Processing… large manuals can take a few minutes on CPU' : 'Add PDF or Word documents'}
        </label>
        {log.length > 0 && <pre className="log">{log.join('\n')}</pre>}
        <table className="docs">
          <thead><tr><th>Title</th><th>Type</th><th>Pages</th><th>Chunks</th><th /></tr></thead>
          <tbody>
            {docs === null && <tr><td colSpan={5}>Loading…</td></tr>}
            {docs?.length === 0 && <tr><td colSpan={5}>No documents yet.</td></tr>}
            {docs?.map((d) => (
              <tr key={d.id}>
                <td><a href={`/api/documents/${d.id}/file`} target="_blank" rel="noreferrer">{d.title}</a><div className="fn">{d.filename}</div></td>
                <td>{d.kind.toUpperCase()}</td>
                <td>{d.pages}</td>
                <td>{d.chunks}</td>
                <td>
                  <button className="ghost danger" onClick={async () => {
                    if (!confirm(`Remove "${d.title}" and its file?`)) return;
                    await deleteDocument(d.id);
                    refresh();
                  }}>Remove</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
