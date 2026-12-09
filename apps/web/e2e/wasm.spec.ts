// The same build on a static host (`vite preview`): no /meta, so the page boots Relate WASM over the seed slice.
import { expect, test } from '@playwright/test';
import { shoot } from './shots';

test('boots the browser slice and finds both namesakes', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // One eval walk, as copy-results writes it (the real ones land when the eval's walked runs finish).
  await page.route('**/results/walks.json', (r) =>
    r.fulfill({
      contentType: 'application/json',
      body: JSON.stringify([
        {
          qid: 'instance_id_fixture',
          run: 'small-F',
          tier: 'small',
          method: 'F',
          model: 'fixture',
          outcome: 'answered',
          correct: null,
          reason: null,
          cypher: null,
          tokensIn: 0,
          tokensOut: 0,
          usd: 0,
          ms: 0,
          question: 'fixture: the Mossack Fonseca intermediaries',
          baselines: {},
          steps: [
            { op: 'start', args: { label: 'Intermediary' }, ok: true, refusal: null, frontier: 26768, ms: 1 },
            { op: 'filter', args: { key: 'name', op: '=', value: 'MOSSACK FONSECA & CO.' }, ok: true, refusal: null, frontier: 2, ms: 1 },
          ],
        },
      ]),
    }),
  );
  await page.goto('/app/');
  await expect(page.getByTestId('mode-banner')).toHaveText(/browser slice · story-centred [\d,]+ of 1,969,309 nodes/);
  await expect(page.getByTestId('boot-progress')).toBeVisible();
  await expect(page.locator('.phases .now')).toBeVisible();
  await shoot(page, 'wasm-1440-boot');

  // Static tabs work while the engine boots.
  await page.getByTestId('tab-eval').click();
  await expect(page.getByTestId('scoreboard')).toBeVisible();
  // The headline set first (the README's denominators), every question one click away.
  await expect(page.getByTestId('tile')).toHaveCount(95);
  await page.getByTestId('set-all').click();
  await expect(page.getByTestId('tile')).toHaveCount(115);
  await page.getByTestId('set-headline').click();
  // One column per README column (the latest runs first), strong v2 included; the walk's total follows the column.
  await expect(page.locator('[data-testid^="col-"]')).toHaveText(['Small', 'Strong', 'Small · v1', 'Small · v2', 'Strong · v1', 'Strong · v2']);
  await page.getByTestId('col-strongV2').click();
  await expect(page.getByTestId('total-F')).toContainText('claude-sonnet-5-5');
  await shoot(page, 'wasm-1440-eval');

  // An eval walk picked while the engine boots waits for it, then replays.
  await page.getByTestId('tab-replays').click();
  await page.getByTestId('eval-walks').getByTestId('replay-item').first().click();
  await expect(page.getByTestId('replay-waiting')).toBeVisible();

  await expect(page.locator('[data-engine="ready"]')).toBeAttached({ timeout: 90_000 });
  await page.getByTestId('replay-next').click();
  await expect.poll(() => page.getByTestId('cypher').textContent()).toBe('MATCH (i0:Intermediary)\nRETURN count(i0) AS count_i0');
  await page.getByTestId('replay-next').click();
  await expect(page.getByTestId('frontier-size')).toHaveText('2');
  // The seed's ledger: six correct strong-F v3 walks and the canonical story walk, each with its route.
  const walks = page.getByTestId('ledger-walks').getByTestId('replay-item');
  await expect(walks).toHaveCount(7);
  await expect(page.getByTestId('ledger-error')).toHaveCount(0);
  // Eval walks carry the eval's verdict and their run's label; the story walk is not an eval walk.
  const evalMarked = walks.filter({ has: page.getByTestId('eval-mark') });
  await expect(evalMarked).toHaveCount(6);
  await expect(evalMarked.first().getByTestId('eval-mark')).toHaveText('eval: correct');
  await expect(evalMarked.first().getByTestId('replay-run')).toHaveText('Strong');
  await walks.filter({ hasText: 'Who are the officers of the shelf companies' }).click();
  await page.getByTestId('replay-end').click();
  await expect(page.getByTestId('replay-pos')).toHaveText('step 6 of 6');
  await expect(page.getByTestId('cypher')).toContainText('officer_of');
  await page.getByTestId('tab-routes').click();
  await expect(page.getByTestId('route')).toHaveCount(7);
  await expect(page.getByTestId('routes-error')).toHaveCount(0);
  await page.getByTestId('tab-walk').click();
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
