import { expect, test } from '@playwright/test';
test.use({ viewport: { width: 390, height: 844 }, storageState: { cookies: [], origins: [] } });
/** The sign-in card fits a phone, as in the iOS app's sign-in sheet (CLOUD-58). */
test('sign-in fits a phone', async ({ page }) => {
  await page.goto('/sign-in');
  const card = page.locator('.card').first();
  await expect(card).toBeVisible();
  const box = (await card.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
