import { defineConfig } from '@playwright/test';

// The deployed site (GitHub Pages), no local servers: PAGES_URL=https://<user>.github.io/ferrata/ npx playwright test -c e2e/pages.config.ts
const url = process.env.PAGES_URL;
if (!url) throw new Error('set PAGES_URL to the deployed site, e.g. https://<user>.github.io/ferrata/');

export default defineConfig({
  testDir: '.',
  testMatch: /pages\.spec\.ts/,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  workers: 1,
  retries: 1,
  reporter: [['list']],
  use: { baseURL: url.endsWith('/') ? url : `${url}/`, viewport: { width: 1440, height: 900 } },
});
