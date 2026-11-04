import { test, expect } from '@playwright/test';

test('graph search, focus, hover, shared papers and reset work without AI', async ({ page }, info) => {
  let ai = 0;
  await page.route('**/api/ai', route => { ai++; return route.abort(); });
  const data = await (await page.request.get('/nichd-pub/api/analytics')).json();
  expect(data.people.length).toBeGreaterThan(0);
  await page.goto('/nichd-pub/?view=atlas&atlas=coauthors');
  const search = page.getByRole('combobox', { name: 'Find a DIR author' });
  await search.fill(data.people[0].label);
  await expect(page.getByRole('listbox').getByRole('option').first()).toBeVisible();
  await search.press('Enter');
  await expect(page.locator('.graph-center')).toHaveCount(1);
  await expect(page.getByRole('navigation', { name: 'Coauthor graph path' })).toContainText(data.people[0].label);
  await expect(page.locator('.network-canvas.is-loading')).toHaveCount(0);
  await page.locator('.graph-center').hover();
  await page.locator('.react-flow__edge').first().click({ force: true });
  await expect(page.locator('.graph-pair li').first()).toBeVisible();
  await page.getByRole('button', { name: 'Close shared papers' }).click();
  await expect(page.locator('.graph-pair')).toHaveCount(0);
  await page.getByRole('button', { name: 'Reset to all coauthors' }).click();
  await expect(page.locator('.graph-center')).toHaveCount(0);
  await page.route('**/api/analytics?*', route => {
    if (new URL(route.request().url()).searchParams.has('focus'))
      return route.fulfill({ json: { ...data, nodes: [], edges: [], focus: undefined } });
    return route.continue();
  });
  await search.fill(data.people[0].label);
  await search.press('Enter');
  await expect(page.locator('.network-canvas.is-loading')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Coauthor graph path' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(ai).toBe(0);
  await page.screenshot({ path: `docs/coauthor-v0459-${info.project.name}.png`, fullPage: true });
});
