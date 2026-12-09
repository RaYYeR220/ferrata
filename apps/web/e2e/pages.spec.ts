// The live GitHub Pages site (e2e/pages.config.ts): the landing loads, the workbench boots the WASM slice in ≤ 60 s
// (≈12–18 s on a desktop; a shared CI runner is slower), and a name search returns both Mossack Fonseca namesakes
// with their degrees.
import { expect, test } from '@playwright/test';

test('landing, then the workbench on the browser slice', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('./');
  await expect(page.locator('h1')).toContainText('Agents that walk the graph');
  await expect(page.getByTestId('field')).toHaveAttribute('data-layout', /BVI/);

  await page.getByTestId('cta-walk').click();
  await expect(page).toHaveURL(/\/app\/$/);
  const t0 = Date.now();
  await expect(page.locator('[data-engine="ready"]')).toBeAttached({ timeout: 60_000 });
  test.info().annotations.push({ type: 'boot-ms', description: String(Date.now() - t0) });

  const search = page.getByTestId('search-input');
  await search.fill('MOSSACK FONSECA & CO.');
  await search.press('Enter');
  const namesakes = page.locator('[data-testid="hit"][data-namesake="true"]');
  await expect(namesakes).toHaveCount(2);
  await expect(namesakes.filter({ hasText: 'Panama' }).getByTestId('hit-degree')).toHaveText('4,364');
  expect(errors).toEqual([]);
});
