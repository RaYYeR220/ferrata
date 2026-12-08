// The same build on a static host (`vite preview`): no /meta, so the page boots Relate WASM over the seed slice.
import { expect, test } from '@playwright/test';
import { shoot } from './shots';

test('boots the browser slice and finds both namesakes', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(page.getByTestId('mode-banner')).toHaveText(/browser slice · story-centred [\d,]+ of 1,969,309 nodes/);
  await expect(page.getByTestId('boot-progress')).toBeVisible();
  await expect(page.locator('.phases .now')).toBeVisible();
  await shoot(page, 'wasm-1440-boot');

  // Static tabs work while the engine boots.
  await page.getByTestId('tab-eval').click();
  await expect(page.getByTestId('scoreboard')).toBeVisible();
  await expect(page.getByTestId('tile')).toHaveCount(115);
  await shoot(page, 'wasm-1440-eval');
  await page.getByTestId('tab-walk').click();

  await expect(page.locator('[data-engine="ready"]')).toBeAttached({ timeout: 90_000 });
  const bootMs = Number(await page.locator('html').getAttribute('data-boot-ms'));
  test.info().annotations.push({ type: 'boot-ms', description: String(bootMs) });
  console.log(`wasm boot: ${bootMs} ms`);

  const search = page.getByTestId('search-input');
  await search.fill('MOSSACK FONSECA & CO.');
  await search.press('Enter');
  const namesakes = page.locator('[data-testid="hit"][data-namesake="true"]');
  await expect(namesakes).toHaveCount(2);
  await expect(namesakes.filter({ hasText: 'Panama' }).getByTestId('hit-degree')).toHaveText('4,364');
  await namesakes.filter({ hasText: 'Panama' }).click();
  await page.locator('[data-testid="hop"][data-type="intermediary_of"][data-dir="out"]').click();
  await expect(page.getByTestId('frontier-size')).toHaveText('4,364');
  await shoot(page, 'wasm-1440-walk');

  await page.setViewportSize({ width: 390, height: 844 });
  await shoot(page, 'wasm-390-walk', true);

  expect(errors).toEqual([]);
});
