import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { EVAL_FINAL, evalHeadline } from './src/landing/eval.ts';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The landing's eval slot (src/landing/eval.ts): "eval pending" unless EVAL_FINAL is set AND eval/results/summary.json
// is committed and unmodified here, so a working copy's mid-run results never reach a build.
const summaryPath = here('../../eval/results/summary.json');
const committed = (path: string): boolean => {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', path], { cwd: here('.'), stdio: 'ignore' });
    execFileSync('git', ['diff', '--quiet', 'HEAD', '--', path], { cwd: here('.'), stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
let evalLine = null;
try {
  evalLine = EVAL_FINAL && existsSync(summaryPath) && committed(summaryPath) ? evalHeadline(JSON.parse(readFileSync(summaryPath, 'utf8'))) : null;
} catch {
  evalLine = null;
}

// One build, two hosts: `ferrata ui` serves it at / and GitHub Pages under /ferrata/. The default base is
// relative ('./'), which works at any directory root; FERRATA_BASE pins it (e.g. FERRATA_BASE=/ferrata/).
// Two pages: the landing (index.html, no engine) and the workbench (app/index.html).
export default defineConfig({
  base: process.env.FERRATA_BASE ?? './',
  appType: 'mpa',
  plugins: [react()],
  define: { __FERRATA_EVAL__: JSON.stringify(evalLine) },
  resolve: {
    alias: [
      // Workspace packages compile from source (as in tests), so the engine's worker is bundled by Vite.
      { find: /^@ferrata\/core$/, replacement: here('../../packages/core/src/index.ts') },
      { find: /^@ferrata\/engine-wasm$/, replacement: here('../../packages/engine-wasm/src/index.ts') },
      { find: /^@ferrata\/engine-http$/, replacement: here('../../packages/engine-http/src/index.ts') },
      // Core's goal embedding (and its 27 MB model runtime) is never used in the page: routes show by signature.
      { find: /^@huggingface\/transformers$/, replacement: here('./src/stub/transformers.ts') },
      { find: /^node:url$/, replacement: here('./src/stub/node-url.ts') },
    ],
  },
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 800,
    rollupOptions: { input: { index: here('index.html'), app: here('app/index.html') } },
  },
  preview: { host: '127.0.0.1' },
});
