# baremetal-rag

An offline, CPU-only chatbot that answers maintenance questions from your own documents.
A technician describes a symptom or enters a fault code. The app finds the relevant passages in
the PDF/Word manuals, a local LLM writes an answer that cites them, and every citation links to the
exact page so the technician can check the source.

- **Fully offline.** No cloud services. Models run locally through [llama.cpp](https://github.com/ggml-org/llama.cpp).
- **CPU only.** Small quantized models, sized for prompt-processing speed on CPU.
- **Small dependency footprint.** 4 runtime npm packages (see [Dependencies](#dependencies)).

## How it works

```
 PDF / DOCX ─► parse (layout-aware) ─► chunks + metadata ─► embeddings ─► Postgres
                                       (doc, page, section,              (full-text index,
                                        table rows, fault codes)          pgvector or in-memory)

 question ─► extract codes ─┬─ vector search ──────┐
                            ├─ full-text search ───┼─► fuse (RRF) ─► rerank ─► top 5 chunks
                            └─ exact code match ───┘                              │
                                        answer with [n] citations ◄─ local LLM ◄──┘
```

| Stage | What it does | Why |
|---|---|---|
| Parsing ([server/ingest/pdf.ts](server/ingest/pdf.ts), [docx.ts](server/ingest/docx.ts)) | Rebuilds reading order from glyph positions: two-column pages, tables (columns inferred from x positions), headings (font size / bold), running headers removed, WARNING/CAUTION kept with their text, figure captions, pages with diagrams | Manuals are mostly tables and multi-column layouts that plain text extraction scrambles |
| Chunking ([chunk.ts](server/ingest/chunk.ts)) | ~220-word chunks that never cross a section. Large tables are split by row with the header repeated | On CPU, every prompt token costs time. Small, self-contained chunks keep the prompt around 1.5k tokens |
| Code extraction ([codes.ts](server/ingest/codes.ts)) | Pulls out OBD-II codes (P0420), J1939 SPN/FMI, "fault code 23", and model/part numbers | Embedding models are poor at exact identifiers, so exact matches get a separate boost |
| Retrieval ([retrieve.ts](server/retrieve.ts)) | Vector + Postgres full-text + code match, fused with Reciprocal Rank Fusion, then a cross-encoder reranker | Combining search methods beats any single one, and the reranker picks the best few to show the LLM |
| Answering ([prompt.ts](server/prompt.ts)) | The LLM may use only the numbered sources, must cite them, must repeat warnings, and must say when the answer isn't in the docs | Makes answers checkable and reduces made-up content |
| Diagrams (optional, `--diagrams`) | The vision-capable chat model describes figures at ingestion time. Descriptions become searchable and are cached | Lets "where is the fuel filter drain" find an illustration that has little text |

## Requirements

- Node.js **23.6+** (runs TypeScript directly with no build step; developed on Node 25)
- PostgreSQL 14+ (the `pgvector` extension is optional; without it vector search runs in memory)
- llama.cpp `llama-server` binary for your OS (CPU build)
- Three GGUF model files (~4.2 GB total):

| Role | Model | File | Size |
|---|---|---|---|
| Chat + diagrams | Qwen3.5-4B (Apache-2.0) | `Qwen3.5-4B-Q4_K_M.gguf` + `mmproj-F16.gguf` from `unsloth/Qwen3.5-4B-GGUF` | 2.7 GB + 0.7 GB |
| Embeddings | nomic-embed-text v1.5 (Apache-2.0) | `nomic-embed-text-v1.5.Q8_0.gguf` from `nomic-ai/nomic-embed-text-v1.5-GGUF` | 0.15 GB |
| Reranker | bge-reranker-v2-m3 (Apache-2.0) | `bge-reranker-v2-m3-Q8_0.gguf` from `gpustack/bge-reranker-v2-m3-GGUF` | 0.6 GB |

Any model can be swapped through `.env`. If the server has more cores and RAM, `Qwen3.5-9B-Q4_K_M` gives better answers at about half the speed.

## Setup

```bash
npm install
cp .env.example .env            # edit DATABASE_URL, paths and thread counts

# Put llama-server (and its DLLs/.so files) in runtime/bin/ and the .gguf files in runtime/models/
# (or point LLAMA_SERVER_BIN / *_MODEL in .env somewhere else).

npm run db:up                   # dev only: Postgres + pgvector in Docker on port 5433
npm run models                  # starts chat :8081, embeddings :8082, reranker :8083 (keep running)
npm run ingest                  # parses and indexes everything in data/docs/
npm run build:web
npm start                       # http://localhost:3000
```

Documents can also be uploaded from the **Documents** panel in the UI.

**Windows shortcut:** `start.bat` does all of the above in order. It starts Docker if needed, then
Postgres, the model servers (in a minimized "RAG models" window), indexing, a UI build if one is
missing, and the app (in a "RAG app" window), then opens the browser. `stop.bat` shuts it all down
and keeps the database data.

### Deploying to an offline server

Nothing downloads at runtime. Copy across:
1. The repo including `node_modules/` (or install from your internal registry; see below).
2. `runtime/bin/`: the llama.cpp release for the server's OS (`llama-<build>-bin-ubuntu-x64.tar.gz` for Linux).
3. `runtime/models/*.gguf`.

Then set `DATABASE_URL` to the local Postgres and run `npm run models`, `npm run ingest`, `npm start`.
For a server, run the model launcher and the app under systemd (or similar) so they restart on boot.

## Commands

| Command | Purpose |
|---|---|
| `npm run models [chat\|embed\|rerank]` | Start llama.cpp servers (all three by default) |
| `npm run ingest` | Index new/changed files in `data/docs/` (unchanged files are skipped by hash) |
| `npm run ingest -- --force` | Re-index everything |
| `npm run ingest -- --diagrams 20` | Also describe up to 20 diagrams per document with the vision model (slow on CPU, ~20-40 s each; cached in `data/derived/`) |
| `npm run ingest -- --prune` | Drop documents whose files were removed |
| `npm run eval` | Retrieval accuracy on `eval/questions.json` (hit@1, hit@5, MRR) |
| `npm run eval -- --answers` | Also generate answers and measure time to first token |
| `node scripts/inspect.ts <file> [from] [to]` | Print the parsed blocks of a document (debugging extraction) |
| `npm run typecheck` | TypeScript check |

## Configuration (`.env`)

| Variable | Default | Notes |
|---|---|---|
| `DATABASE_URL` | `postgres://rag:rag@localhost:5433/rag` | |
| `CHAT_THREADS` / `EMBED_THREADS` / `RERANK_THREADS` | 8 / 4 / 4 | CPU threads per model server |
| `CHAT_CTX` | 8192 | LLM context window |
| `RETRIEVE_CANDIDATES` | 40 | Hits taken from each search method |
| `RERANK_TOP_N` | 20 | Fused candidates sent to the reranker |
| `CONTEXT_CHUNKS` | 5 | Sources given to the LLM (the main latency lever) |

## Dependencies

All npm packages, including transitive ones (26 total):

| Package | Why | Transitive |
|---|---|---|
| `react`, `react-dom` | UI | `scheduler` |
| `pg` | Postgres client | `pg-pool`, `pg-protocol`, `pg-types`, `pgpass`, `pg-connection-string`, `pg-int8`, `pg-cloudflare`, `postgres-array`, `postgres-bytea`, `postgres-date`, `postgres-interval`, `split2`, `xtend` |
| `pdfjs-dist` | PDF text + layout extraction (Mozilla) | optional: `@napi-rs/canvas` |
| dev: `typescript`, `esbuild`, `@types/*` | Type checking, UI bundling | `@esbuild/<platform>`, `csstype`, `undici-types` |

`@napi-rs/canvas` is optional and used only to render PDF pages for `--diagrams`. If your registry
doesn't carry it, install with `npm install --omit=optional` and keep `@esbuild/<platform>`
(esbuild needs its platform package). Everything except diagram descriptions keeps working.

Deliberately avoided: Express (uses `node:http`), Vite (esbuild directly), mammoth/jszip (the DOCX
reader is about 300 lines in `server/ingest/`), LangChain/LlamaIndex, Markdown libraries, CSS frameworks.

## Project layout

```
server/
  main.ts            HTTP API + static UI (node:http)
  retrieve.ts        hybrid search + rerank
  prompt.ts          prompt construction, follow-up query handling
  llm.ts             llama.cpp clients (chat stream, embeddings, rerank)
  db.ts / vectors.ts schema, pgvector or in-memory vector search
  ingest/            pdf.ts, docx.ts (+ zip.ts, xml.ts), chunk.ts, codes.ts, render.ts, ingest.ts, cli.ts
web/src/             React UI (App.tsx, Answer.tsx, api.ts, styles.css)
scripts/             models.ts (launch llama.cpp), build-web.ts, inspect.ts, make-sample-docx.ts
eval/                questions.json + run.ts
data/docs/           source documents (gitignored)
```

## Sample documents

Public-domain U.S. government manuals used for development (not committed):

- FAA-H-8083-32B *AMT Handbook – Powerplant*, Ch. 10 (faa.gov)
- TM 9-2320-280-10 HMMWV operator's manual, TM 9-2320-387-10, TM 9-2320-209-10-3 (Internet Archive)
- `Engine_Troubleshooting_Guide.docx`, generated from the FAA chapter by `scripts/make-sample-docx.ts` to test Word ingestion

## Known limitations

- **Scanned PDFs** (image-only pages) have no text layer and are skipped. Adding OCR (e.g. Tesseract) would be a separate step.
- **Table extraction is heuristic.** Ruled tables with clear columns work well. Tables whose cells wrap across many lines can merge or split oddly. Use `scripts/inspect.ts` to see what was extracted.
- **DOCX page numbers are approximate**, based on where Word last laid out the pages. Citations open a text view at the exact passage instead.
- **One answer is generated at a time.** Concurrent questions queue, which is deliberate on CPU. Time to first word grows with `CONTEXT_CHUNKS`.
- No authentication. Add it before exposing beyond a trusted network.
