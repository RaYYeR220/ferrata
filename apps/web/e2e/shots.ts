import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';

/** Saves a screenshot when FERRATA_SHOTS names a directory (for reports); otherwise does nothing. */
export async function shoot(page: Page, name: string, fullPage = false): Promise<void> {
  const dir = process.env.FERRATA_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage, animations: 'disabled' });
}
