import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Every workspace package resolves to its TypeScript source, so tests need no build.
export const alias = {
  '@ferrata/core': src('./packages/core/src/index.ts'),
  '@ferrata/engine-native': src('./packages/engine-native/src/index.ts'),
  '@ferrata/engine-wasm': src('./packages/engine-wasm/src/index.ts'),
  '@ferrata/engine-http': src('./packages/engine-http/src/index.ts'),
  '@ferrata/agent': src('./packages/agent/src/index.ts'),
  '@ferrata/eval': src('./eval/src/index.ts'),
  ferrata: src('./apps/cli/src/index.ts'),
};

export default defineConfig({
  resolve: { alias },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'eval/test/**/*.test.ts'],
  },
});
