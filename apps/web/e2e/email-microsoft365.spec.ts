import { expect, test } from '@playwright/test';
import { ADMIN_STATE } from './global-setup';

/** Admin → Email offers Microsoft 365 through Graph (without saving: the dev settings stay as they are). */
test.use({ storageState: ADMIN_STATE });

test('Microsoft 365 asks for the tenant, the app and its secret, with setup steps', async ({
  page,
}) => {
  await page.goto('/admin/email');
  await page.getByRole('radio', { name: 'Microsoft 365' }).check();
  await expect(page.getByLabel('Directory (tenant) ID')).toBeVisible();
  await expect(page.getByLabel('Application (client) ID')).toBeVisible();
  await expect(page.getByLabel('Client secret')).toBeVisible();
  await expect(page.getByLabel('Server', { exact: true })).toHaveCount(0);
  await page.getByText('How to set it up in Microsoft Entra ID').click();
  await expect(page.getByText('Mail.Send')).toBeVisible();
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true });
});
