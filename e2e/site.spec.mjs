import { expect, test } from '@playwright/test';

test('the homepage renders at the device viewport', async ({ page }) => {
  await page.route('https://www.googletagmanager.com/**', (route) =>
    route.fulfill({ contentType: 'application/javascript', body: '' }));

  const response = await page.goto('/');
  expect(response?.ok()).toBe(true);
  await expect(page.getByRole('main').getByRole('heading', { level: 1 }).first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('the preview serves the current build marker without caching', async ({ request }) => {
  const response = await request.get('/version.json');
  await expect(response).toBeOK();
  expect(response.headers()['cache-control']).toContain('no-store');
  expect(await response.json()).toEqual({ commit: process.env.GITHUB_SHA ?? 'local' });
});
