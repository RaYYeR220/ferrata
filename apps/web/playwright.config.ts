import { defineConfig } from '@playwright/test';

// Two servers over one build (apps/web/dist, built by `npm run e2e`):
//  - http: `ferrata ui --record` on a throwaway copy of stores/offshoreleaks-slice (the page finds /meta);
//  - wasm: `vite preview`, a plain static host (no /meta), so the page boots Relate WASM over the seed; the landing
//    (/) is tested here too. The workbench is /app/.
const HTTP_PORT = 7411;
const WASM_PORT = 7412;

export default defineConfig({
  testDir: 'e2e',
  timeout: 180_000,
  expect: { timeout: 30_000 },
  workers: 1,
  reporter: [['list']],
  use: { viewport: { width: 1440, height: 900 }, trace: 'retain-on-failure' },
  projects: [
    { name: 'http', testMatch: /(workbench|tabs)\.spec\.ts/, use: { baseURL: `http://127.0.0.1:${HTTP_PORT}` } },
    { name: 'wasm', testMatch: /(wasm|landing)\.spec\.ts/, use: { baseURL: `http://127.0.0.1:${WASM_PORT}` } },
  ],
  webServer: [
    {
      command: `node e2e/serve-ui.mjs ${HTTP_PORT}`,
      url: `http://127.0.0.1:${HTTP_PORT}/meta`,
      timeout: 180_000,
      reuseExistingServer: false,
      stdout: 'pipe',
    },
    {
      command: `npx vite preview --port ${WASM_PORT} --strictPort --host 127.0.0.1`,
      url: `http://127.0.0.1:${WASM_PORT}/`,
      timeout: 60_000,
      reuseExistingServer: false,
    },
  ],
});
