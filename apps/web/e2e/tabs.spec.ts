// Connect and Routes against the same `ferrata ui --record` server: two names joined by real edges, the path
// turned into a walk with its compiled query, and a recorded answer showing up as a reusable route.
import { expect, test } from '@playwright/test';
import { shoot } from './shots';

test('connect two names, walk the path, record it, walk the route', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/#connect');
  await expect(page.locator('[data-engine="ready"]')).toBeAttached();

  // The Wintris path: WINTRIS INC. <- intermediary_of - INTERCONSULT - intermediary_of -> NORTHERN LIGHT FINANCE LTD.
  for (const [side, name] of [
    ['connect-from', 'WINTRIS INC.'],
    ['connect-to', 'NORTHERN LIGHT FINANCE LTD.'],
  ] as const) {
    await page.getByTestId(`${side}-input`).fill(name);
    await page.getByTestId(`${side}-input`).press('Enter');
    await page.getByTestId(`${side}-hit`).filter({ hasText: name }).first().click();
  }
  await page.getByTestId('connect-run').click();
  const path = page.getByTestId('path').first();
  await expect(path).toContainText('INTERCONSULT');
  await expect(path).toContainText('intermediary_of');
  await shoot(page, 'http-1440-connect');

  // Walking the path compiles it: every node pinned, every hop a real edge in its real direction.
  await path.getByRole('button', { name: 'Walk this path' }).click();
  await expect(page.getByTestId('tab-walk')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('cypher')).toContainText('MATCH (e0:Entity)<-[r1:intermediary_of]-(i1:Intermediary)-[r2:intermediary_of]->(e2:Entity)');
  await expect(page.getByTestId('frontier-size')).toHaveText('1');
  await expect(page.getByTestId('refused-count')).toContainText('refused: 0');

  // An answered walk, recorded, becomes a route; walking the route rebuilds the same query.
  await page.getByTestId('run').click();
  await expect(page.getByTestId('answer-count')).toHaveText('1');
  const query = await page.getByTestId('cypher').textContent();
  await page.getByTestId('save-walk').click();
  await expect(page.getByTestId('saved-line')).toContainText('route');
  await page.getByTestId('tab-routes').click();
  const route = page.getByTestId('route').filter({ hasText: '[intermediary_of{}]' }).first();
  await expect(route).toBeVisible();
  await route.click();
  await shoot(page, 'http-1440-routes');
  await page.getByRole('button', { name: 'Walk this route' }).click();
  await expect(page.getByTestId('tab-walk')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('cypher')).toHaveText(query!);

  expect(errors).toEqual([]);
});
