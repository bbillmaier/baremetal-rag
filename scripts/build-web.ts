/**
 * Bundles the React UI with esbuild (the only build tool; no Vite/webpack).
 *   npm run build:web            one-off production build -> web/dist
 *   npm run dev:web              rebuild on change (run `npm start` alongside and refresh)
 */
import * as esbuild from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const watch = process.argv.includes('--watch');
mkdirSync(resolve(root, 'web/dist'), { recursive: true });
copyFileSync(resolve(root, 'web/index.html'), resolve(root, 'web/dist/index.html'));

const options: esbuild.BuildOptions = {
  entryPoints: [resolve(root, 'web/src/main.tsx')],
  bundle: true,
  outdir: resolve(root, 'web/dist'),
  format: 'esm',
  jsx: 'automatic',
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
  target: ['chrome110', 'firefox110', 'safari16', 'edge110'],
  define: { 'process.env.NODE_ENV': JSON.stringify(watch ? 'development' : 'production') },
  logLevel: 'info',
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log('watching web/src ...');
} else {
  await esbuild.build(options);
}
