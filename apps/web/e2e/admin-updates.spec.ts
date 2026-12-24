import { expect, test } from '@playwright/test';
import { ADMIN_STATE } from './global-setup';

test.use({ storageState: ADMIN_STATE });

// The page reads whatever the dev server's updater folders say (KEEPBOX_UPDATER_STATE);
// without them it explains that this server can't update itself.
test('Admin → Updates shows the installed release and what to do', async ({ page }) => {
  await page.goto('/admin/updates');
  await expect(page.getByRole('heading', { name: 'Updates' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Updates' })).toBeVisible();
  await expect(
    page.getByText(/is available|is up to date|can’t update itself/).first(),
  ).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('updates.png'), fullPage: true });
  const update = page.getByRole('button', { name: 'Update now' });
  if (await update.isVisible()) {
    await update.click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('confirm.png') });
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  }
});
