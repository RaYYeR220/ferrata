import { copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { defineConfig } from 'tsup';

const require = createRequire(import.meta.url);

export default defineConfig({
  entry: { index: 'src/index.ts', worker: 'src/worker.ts' },
  format: ['esm'],
  dts: true,
  clean: true,
  // dist/worker.js runs as a module worker, where bare imports do not resolve (no import map): it carries core and
  // Relate WASM itself. Core's embedding model is only imported on demand, never in the worker.
  noExternal: ['@ferrata/core', '@relate/relate-wasm'],
  external: ['@huggingface/transformers'],
  // relate.js fetches relate_bg.wasm next to itself, which is next to dist/worker.js once bundled.
  onSuccess: async () => copyFileSync(require.resolve('@relate/relate-wasm/relate_bg.wasm'), 'dist/relate_bg.wasm'),
});
