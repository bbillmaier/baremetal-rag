/**
 * Starts the three llama.cpp servers the app needs (chat, embeddings, reranker)
 * and keeps them in the foreground. Ctrl+C stops all of them.
 *
 *   npm run models            start all three
 *   npm run models -- chat    start only the chat server (likewise: embed, rerank)
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { config } from '../server/config.ts';

const port = (url: string) => new URL(url).port;

const servers: Record<string, string[]> = {
  chat: [
    '-m', config.chatModel,
    ...(config.chatMmproj && existsSync(config.chatMmproj) ? ['--mmproj', config.chatMmproj] : []),
    '--port', port(config.chatUrl),
    '-c', String(config.chatCtx),
    '-np', '1',               // one slot: on CPU, concurrent generations just split the cores
    '--jinja',
    '--reasoning-budget', '0', // answers must start streaming quickly; no hidden "thinking"
    ...(config.chatThreads ? ['-t', String(config.chatThreads)] : []),
  ],
  embed: [
    '-m', config.embedModel,
    '--port', port(config.embedUrl),
    '--embedding', '--pooling', 'mean',
    '-c', '16384', '-np', '4', '-b', '4096', '-ub', '4096', // 4096 tokens per slot: headroom over the chunker's cap
    ...(config.embedThreads ? ['-t', String(config.embedThreads)] : []),
  ],
  rerank: [
    '-m', config.rerankModel,
    '--port', port(config.rerankUrl),
    '--reranking',
    '-c', '16384', '-np', '8', '-b', '2048', '-ub', '2048',
    ...(config.rerankThreads ? ['-t', String(config.rerankThreads)] : []),
  ],
};

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(servers);

if (!existsSync(config.llamaServerBin)) {
  console.error(`llama-server not found at ${config.llamaServerBin}. See README "Setup".`);
  process.exit(1);
}

const children: ChildProcess[] = [];
for (const name of wanted) {
  const args = servers[name];
  if (!args) throw new Error(`Unknown server "${name}". Choose from: ${Object.keys(servers).join(', ')}`);
  const model = args[args.indexOf('-m') + 1];
  if (!existsSync(model)) {
    console.error(`[${name}] model file missing: ${model}`);
    continue;
  }
  const child = spawn(config.llamaServerBin, ['--host', '127.0.0.1', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const log = (buf: Buffer) => {
    for (const line of buf.toString().split(/\r?\n/)) {
      // llama-server is chatty; surface only startup, errors and request summaries.
      if (/error|listening|loaded|failed|warn/i.test(line)) console.log(`[${name}] ${line}`);
    }
  };
  child.stdout!.on('data', log);
  child.stderr!.on('data', log);
  child.on('exit', (code) => console.log(`[${name}] exited with code ${code}`));
  children.push(child);
}

const stop = () => {
  for (const c of children) c.kill();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
