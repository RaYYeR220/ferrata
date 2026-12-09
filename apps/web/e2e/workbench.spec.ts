// The workbench against `ferrata ui --store <copy of stores/offshoreleaks-slice> --record` (HTTP mode).
// The canonical story: Mossack Fonseca (Panama) -> intermediary_of -> Entity {BVI, Shelf company} = 612.
import { expect, test, type Page } from '@playwright/test';
import { shoot } from './shots';

const CANONICAL =
  'MATCH (i0:Intermediary)-[r1:intermediary_of]->(e1:Entity)\n' +
  'WHERE i0.name = $p0 AND i0.countries = $p1 AND e1.jurisdiction = $p2 AND e1.status = $p3\n' +
  'RETURN count(e1) AS count_e1';

// JUDGES.md step 8: one hop further, grouped by officer.
const GROUPED =
  'MATCH (i0:Intermediary)-[r1:intermediary_of]->(e1:Entity)<-[r2:officer_of]-(o2:Officer)\n' +
  'WHERE i0.name = $p0 AND i0.countries = $p1 AND e1.jurisdiction = $p2 AND e1.status = $p3\n' +
  'RETURN o2.name AS o2_name, count(DISTINCT e1) AS count_e1\n' +
  'ORDER BY count_e1 DESC, o2_name\n' +
  'LIMIT 50';

const size = (page: Page) => page.getByTestId('frontier-size');
/** The exact statement, line breaks included (toHaveText would collapse whitespace). */
const cypherIs = (page: Page, text: string) => expect.poll(() => page.getByTestId('cypher').textContent()).toBe(text);

test('walk the story, see a refusal with its fix-it, replay the walk', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/app/');
  await expect(page.getByTestId('mode-banner')).toHaveText(/(full graph · 1,969,309 nodes|slice · story-centred [\d,]+ of 1,969,309 nodes)/);
  await expect(page.locator('[data-engine="ready"]')).toBeAttached();

  // Search: both namesakes, each with its degree, so the walker has to choose.
  const search = page.getByTestId('search-input');
  await search.fill('MOSSACK FONSECA & CO.');
  await search.press('Enter');
  const namesakes = page.locator('[data-testid="hit"][data-namesake="true"]');
  await expect(namesakes).toHaveCount(2);
  const panama = namesakes.filter({ hasText: 'Panama' });
  await expect(panama.getByTestId('hit-degree')).toHaveText('4,364');
  await expect(namesakes.filter({ hasNotText: 'Panama' }).getByTestId('hit-degree')).toHaveText(/^\d[\d,]*$/);

  // Pick Panama, then the intermediary_of row, then jurisdiction BVI, then status Shelf company.
  await panama.click();
  await expect(size(page)).toHaveText('1');
  await page.locator('[data-testid="hop"][data-type="intermediary_of"][data-dir="out"]').click();
  await expect(size(page)).toHaveText('4,364');
  await page.locator('[data-testid="facet-value"][data-key="jurisdiction"][data-value="BVI"]').click();
  await expect(size(page)).toHaveText('1,372');
  await page.locator('[data-testid="facet-value"][data-key="status"][data-value="Shelf company"]').click();
  await expect(size(page)).toHaveText('612');

  // The compiled query is the canonical one, with its values as params, and it runs to its count.
  await cypherIs(page, CANONICAL);
  for (const [name, value] of [
    ['p0', "'MOSSACK FONSECA & CO.'"],
    ['p1', "'Panama'"],
    ['p2', "'BVI'"],
    ['p3', "'Shelf company'"],
  ]) {
    await expect(page.locator(`[data-testid="param"][data-name="${name}"] dd`)).toHaveText(value!);
  }
  await expect(page.getByTestId('param')).toHaveCount(4);
  await page.getByTestId('run').click();
  await expect(page.getByTestId('answer-count')).toHaveText('612');
  await page.locator('.centre').evaluate((e) => (e as HTMLElement).scrollTo(0, 0));
  await shoot(page, 'http-1440-walk');

  // A guessed value is refused in place, with the real value as the fix-it; the walk does not move.
  await page.getByTestId('value-key').selectOption('jurisdiction');
  await page.getByTestId('value-input').fill('British Virgin Islands');
  await page.getByTestId('value-input').press('Enter');
  const refusal = page.getByTestId('refusal');
  await expect(refusal).toContainText('British Virgin Islands');
  await expect(refusal.locator('[data-testid="fixit"][data-value="BVI"]')).toBeVisible();
  await cypherIs(page, CANONICAL);
  await expect(page.getByTestId('refused-count')).toHaveText('refused: 1 this session');
  await shoot(page, 'http-1440-refusal');

  // Write the walk to the ledger, then replay it from the store, step by step.
  await page.getByTestId('save-walk').click();
  await expect(page.getByTestId('saved-line')).toContainText(/saved/i);
  await page.getByTestId('tab-replays').click();
  const walks = page.getByTestId('ledger-walks').getByTestId('replay-item');
  await expect(walks.first()).toBeVisible();
  expect(await walks.count()).toBeGreaterThanOrEqual(1);
  await walks.filter({ hasText: "name = 'MOSSACK FONSECA & CO.'" }).first().click();
  // Step 1 is the search itself (find returns node ids, no pattern yet); step 2 starts the walk.
  await page.getByTestId('replay-next').click();
  await expect(page.getByTestId('replay-pos')).toHaveText('step 1 of 9');
  await expect(page.getByTestId('cypher-empty')).toBeVisible();
  await page.getByTestId('replay-next').click();
  await cypherIs(page, 'MATCH (i0:Intermediary)\nRETURN count(i0) AS count_i0');
  await page.getByTestId('replay-next').click();
  await cypherIs(page, 'MATCH (i0:Intermediary)\nWHERE i0.name = $p0\nRETURN count(i0) AS count_i0');
  await page.getByTestId('replay-end').click();
  await cypherIs(page, CANONICAL);
  await shoot(page, 'http-1440-replay');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('tab-walk').click();
  await shoot(page, 'http-390-walk', true);

  expect(errors).toEqual([]);
});

test('JUDGES.md steps 7 and 8: an invented hop is refused; the shelf companies’ officers, grouped', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/app/');
  await expect(page.locator('[data-engine="ready"]')).toBeAttached();
  const search = page.getByTestId('search-input');
  await search.fill('MOSSACK FONSECA & CO.');
  await search.press('Enter');
  await page.locator('[data-testid="hit"][data-namesake="true"]').filter({ hasText: 'Panama' }).click();
  await page.locator('[data-testid="hop"][data-type="intermediary_of"][data-dir="out"]').click();
  await page.locator('[data-testid="facet-value"][data-key="jurisdiction"][data-value="BVI"]').click();
  await page.locator('[data-testid="facet-value"][data-key="status"][data-value="Shelf company"]').click();
  await expect(size(page)).toHaveText('612');

  // Step 7: a relationship type that does not exist is refused in place, with the hops that do.
  await page.getByTestId('hop-input').fill('INCORPORATED_IN');
  await page.getByTestId('hop-input').press('Enter');
  await expect(page.getByTestId('refusal')).toContainText('INCORPORATED_IN');
  await expect(size(page)).toHaveText('612');

  // Step 8: the officer_of row (in, from Officer) leaves 3 officers; Group by + Run gives each one's count.
  await page.locator('[data-testid="hop"][data-type="officer_of"][data-dir="in"]').click();
  await expect(size(page)).toHaveText('3');
  await page.getByTestId('shape-group').click();
  await cypherIs(page, GROUPED);
  await page.getByTestId('run').click();
  const rows = page.getByTestId('answer').locator('tbody tr');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toHaveText(/FIRST SHAREHOLDERS LIMITED\s*363/);
  await expect(rows.nth(1)).toHaveText(/CUSTODIAN LTD\.\s*5/);
  await expect(rows.nth(2)).toHaveText(/CONSTANT LTD\.\s*1/);
  await page.locator('.centre').evaluate((e) => (e as HTMLElement).scrollTo(0, 0));
  await shoot(page, 'http-1440-officers');

  expect(errors).toEqual([]);
});
