// The landing at / on a static host (`vite preview`): it loads, the hero object moves, island tooltips sit above
// their island and inside the viewport (desktop and phone), the CTA opens the workbench, reduced motion holds still.
import { expect, test, type Page } from '@playwright/test';
import { shoot } from './shots';

interface IslandBox {
  code: string;
  x: number;
  y: number;
  r: number;
  labelTop: number;
}

async function islands(page: Page): Promise<IslandBox[]> {
  await expect(page.getByTestId('field')).toHaveAttribute('data-layout', /BVI/);
  return JSON.parse((await page.getByTestId('field').getAttribute('data-layout'))!) as IslandBox[];
}

/** Hovers an island's centre and checks the tooltip: shown for that island, above it and its label, in view. */
async function hoverAbove(page: Page, code: string): Promise<void> {
  const isl = (await islands(page)).find((i) => i.code === code)!;
  const hero = (await page.getByTestId('hero').boundingBox())!;
  const vh = page.viewportSize()!.height;
  // Bring the island to the middle of the viewport first (phones: the field sits under the copy).
  const pageY = hero.y + (await page.evaluate(() => window.scrollY)) + isl.y;
  await page.evaluate((y) => window.scrollTo(0, Math.max(0, y)), pageY - vh / 2);
  const h = (await page.getByTestId('hero').boundingBox())!;
  await page.mouse.move(h.x + isl.x + 3, h.y + isl.y + 2);
  const tip = page.getByTestId('island-tip');
  await expect(tip).toHaveAttribute('data-code', code);
  await expect(tip).toHaveCSS('opacity', '1');
  await expect(tip).toHaveAttribute('data-side', 'above');
  const t = (await tip.boundingBox())!;
  const vw = page.viewportSize()!.width;
  // Above the island and clear of its label.
  expect(t.y + t.height).toBeLessThanOrEqual(h.y + isl.labelTop + 0.5);
  expect(t.y + t.height).toBeLessThan(h.y + isl.y - isl.r + 0.5);
  // Inside the viewport.
  expect(t.x).toBeGreaterThanOrEqual(0);
  expect(t.y).toBeGreaterThanOrEqual(0);
  expect(t.x + t.width).toBeLessThanOrEqual(vw);
  expect(t.y + t.height).toBeLessThanOrEqual(vh);
}

/** A cheap fingerprint of the canvas pixels. */
const canvasPrint = (page: Page) =>
  page.getByTestId('field').evaluate((c: HTMLCanvasElement) => {
    const d = c.toDataURL('image/png');
    let h = 0;
    for (let i = 0; i < d.length; i += 7) h = (h * 31 + d.charCodeAt(i)) | 0;
    return `${d.length}:${h}`;
  });

test('the landing loads, the field moves, a tooltip sits above its island', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto('/');
  await expect(page.locator('h1')).toHaveText(/Agents that walk the graph\s*can’t make it up\./);
  await expect(page.getByTestId('proof')).toContainText('1,969,309');
  await expect(page.getByTestId('proof')).toContainText('ferrata ui');
  // No numbers on the landing: one line pointing at the workbench's Eval tab.
  const evalLine = page.getByTestId('eval-slot');
  await expect(evalLine).toHaveText('Scored on Neo4j’s own text2cypher benchmark — see the results, including where walking loses.');
  await expect(evalLine).toHaveAttribute('href', 'app/#eval');
  await expect(page.locator('footer')).toContainText('legitimate uses for offshore companies');

  // The object is alive: the menu card opens, its number rolls, the canvas changes.
  await expect(page.getByTestId('hero')).toHaveAttribute('data-step', /\d|c/);
  const a = await canvasPrint(page);
  await page.waitForTimeout(1500);
  const b = await canvasPrint(page);
  expect(b).not.toBe(a);
  await expect(page.getByTestId('menu-card')).toContainText(/26,768|Intermediary|4,364/);
  await shoot(page, 'landing-1440-fold');

  for (const code of ['BVI', 'BAH', 'KY', 'XXX', 'JE']) await hoverAbove(page, code);
  await expect(page.getByTestId('island-tip')).toContainText('JE · Jersey');
  await hoverAbove(page, 'XXX');
  await expect(page.getByTestId('island-tip')).toContainText('no jurisdiction recorded');
  await shoot(page, 'landing-1440-tooltip');

  // The walk reaches its compiled statement, with real PROFILE numbers.
  await expect(page.getByTestId('hero')).toHaveAttribute('data-step', 'c', { timeout: 30_000 });
  await expect(page.getByTestId('menu-card')).toContainText('MATCH (i0:Intermediary)-[r1:intermediary_of]->(e1:Entity)<-[r2:officer_of]-(o2:Officer)');
  await expect(page.getByTestId('menu-card')).toContainText(/PROFILE on the slice · [\d,]+ db hits · [\d.]+ ms/);
  await expect(page.getByTestId('menu-card')).toContainText('FIRST SHAREHOLDERS LIMITED 363');
  await shoot(page, 'landing-1440-compiled');
  expect(errors).toEqual([]);
});

test('on a phone the tooltip still sits above its island, inside the screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByTestId('hero')).toHaveAttribute('data-layout', 'stacked');
  for (const code of ['BVI', 'MLT', 'BAH', 'JE']) await hoverAbove(page, code);
  await shoot(page, 'landing-390-tooltip');
});

test('the main call to action opens the workbench', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('cta-walk').click();
  await expect(page).toHaveURL(/\/app\/$/);
  await expect(page.getByTestId('tab-walk')).toBeVisible();
  await expect(page.getByTestId('mode-banner')).toHaveText(/story-centred [\d,]+ of 1,969,309 nodes/);
  await page.goBack();
  await page.getByTestId('cta-replay').click();
  await expect(page).toHaveURL(/\/app\/#replays$/);
  await expect(page.locator('[data-tab="replays"]')).toBeVisible();
});

test('reduced motion shows the final state and holds it', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(page.getByTestId('hero')).toHaveAttribute('data-step', 'c');
  await expect(page.getByTestId('menu-card')).toContainText('RETURN o2.name AS o2_name, count(DISTINCT e1) AS count_e1');
  const a = await canvasPrint(page);
  await page.waitForTimeout(1200);
  expect(await canvasPrint(page)).toBe(a);
  await expect(page.locator('h1')).toHaveCSS('opacity', '1');
});
