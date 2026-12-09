// Connect and Routes against the same `ferrata ui --record` server: two names joined by real edges, the path
// turned into a walk with its compiled query, and a recorded answer showing up as a reusable route.
import { expect, test } from '@playwright/test';
import { shoot } from './shots';

test('connect two names, walk the path, record it, walk the route', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/app/#connect');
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
  await expect(page.getByTestId('cypher')).toContainText(
    'MATCH (e0:Entity)<-[r1:intermediary_of]-(i1:Intermediary)-[r2:intermediary_of]->(e2:Entity)',
  );
  await expect(page.getByTestId('frontier-size')).toHaveText('1');
  await expect(page.getByTestId('refused-count')).toHaveText('refused: 0 this session');

  // An answered walk, recorded, becomes a route; walking the route rebuilds the same query.
  await page.getByTestId('run').click();
  await expect(page.getByTestId('answer-count')).toHaveText('1');
  const query = await page.getByTestId('cypher').textContent();
  await page.getByTestId('save-walk').click();
  await expect(page.getByTestId('saved-line')).toContainText('route');
  await page.getByTestId('tab-routes').click();
  // The seed carries a few routes of its own; this path has two intermediary_of hops, theirs have one.
  const route = page.getByTestId('route').filter({ hasText: /\[intermediary_of\{\}\].*\[intermediary_of\{\}\]/ }).first();
  await expect(route).toBeVisible();
  await route.click();
  await shoot(page, 'http-1440-routes');
  await page.getByRole('button', { name: 'Walk this route' }).click();
  await expect(page.getByTestId('tab-walk')).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => page.getByTestId('cypher').textContent()).toBe(query);

  expect(errors).toEqual([]);
});

test('a failed name search says so, instead of "no node has these words"', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/names/search', (r) =>
    r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'index unavailable' }) }),
  );
  await page.goto('/app/');
  await expect(page.locator('[data-engine="ready"]')).toBeAttached();
  await page.getByTestId('search-input').fill('MOSSACK FONSECA & CO.');
  await page.getByTestId('search-input').press('Enter');
  await expect(page.getByTestId('search-error')).toContainText('name search failed: index unavailable');
  await expect(page.getByText('No node has these words in its name.')).toHaveCount(0);
  await expect(page.getByTestId('hit')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a replayed answer refused with plain-text suggestions renders in place', async ({ page, request }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/app/');
  const token = await page.locator('meta[name="ferrata-token"]').getAttribute('content');
  // An agent walk whose answer named a variable the walk does not have: core refuses with bad_answer and suggests
  // the walk's variables as plain strings.
  const step = (i: number, op: string, args: unknown, ok: boolean, refusal?: string) => ({
    i,
    op,
    args,
    ok,
    ...(refusal ? { refusal } : {}),
    frontier: 26768,
    menuSize: 0,
    sawNodeIds: [],
    ms: 1,
  });
  const res = await request.post('/ledger/walk', {
    headers: { 'x-ferrata-token': token! },
    data: {
      goal: 'fixture: an answer refused with plain-text suggestions',
      method: 'ferrata',
      model: 'fixture',
      steps: [step(0, 'start', { label: 'Intermediary' }, true), step(1, 'answer', { return: [{ v: 'zz' }] }, false, 'bad_answer')],
      pattern: null,
      outcome: 'error',
      ms: 5,
    },
  });
  expect(res.ok()).toBe(true);

  await page.getByTestId('tab-replays').click();
  await page.getByTestId('ledger-walks').getByTestId('replay-item').filter({ hasText: 'fixture: an answer refused' }).click();
  await page.getByTestId('replay-end').click();
  const refusal = page.getByTestId('refusal');
  await expect(refusal).toContainText("no variable 'zz'");
  await expect(refusal.locator('[data-testid="fixit"][data-value="i0"]')).toBeVisible();
  await expect(page.getByTestId('pane-error')).toHaveCount(0);
  expect(errors).toEqual([]);
});
