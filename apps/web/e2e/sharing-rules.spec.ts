import { expect, test, type Browser, type Page } from '@playwright/test';
import { ADMIN_STATE, STORAGE_STATE } from './global-setup';

/** Sharing rules (CLOUD-66): administrators set them; team-space owners opt in. */

const toast = (page: Page, text: string | RegExp) => page.locator('.toast', { hasText: text });
const tile = (page: Page, name: string) => page.locator('.tile', { hasText: name });
const shot = (page: Page, name: string, browserName: string) =>
  page.screenshot({ path: `test-results/sharing-rules/${name}-${browserName}.png` });

const ALL_ON = {
  personal: { links: true, shares: true },
  team: { links: true, shares: true },
};

async function asAdmin(browser: Browser) {
  const context = await browser.newContext({ storageState: ADMIN_STATE });
  return { context, page: await context.newPage() };
}

async function newFolder(page: Page, name: string) {
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New folder' }).click();
  await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(tile(page, name)).toBeVisible();
}

async function openShare(page: Page, name: string) {
  await tile(page, name).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Share…' }).click();
  return page.getByRole('dialog', { name: `Share “${name}”` });
}

test.describe('sharing rules', () => {
  test.use({ storageState: STORAGE_STATE });

  test('an administrator turns off public links for personal files', async ({
    page,
    browser,
    browserName,
  }) => {
    const admin = await asAdmin(browser);
    try {
      await admin.page.goto('/admin/sharing');
      await expect(admin.page.getByRole('heading', { name: 'Sharing', level: 1 })).toBeVisible();
      const personal = admin.page.getByRole('region', { name: 'Personal files' });
      await personal.getByRole('checkbox', { name: /Public links/ }).uncheck();
      await expect(toast(admin.page, 'Public links turned off for personal files')).toBeVisible();
      await shot(admin.page, 'admin', browserName);

      const folder = `Rules ${browserName} ${Date.now().toString(36)}`;
      await page.goto('/files');
      await newFolder(page, folder);
      const share = await openShare(page, folder);
      await expect(
        share.getByText('Public links are turned off for personal files on this installation.'),
      ).toBeVisible();
      await expect(share.getByRole('button', { name: 'Create public link' })).toHaveCount(0);
      // Sharing with people is a separate switch, still on.
      await expect(share.getByLabel('Add people or groups')).toBeVisible();
      await shot(page, 'share-dialog-personal', browserName);
    } finally {
      // Cookie requests must come from the installation's own origin.
      const origin = new URL(admin.page.url()).origin;
      const reset = await admin.page.request.put('/api/v1/admin/sharing', {
        data: ALL_ON,
        headers: { origin },
      });
      expect(reset.status()).toBe(200);
      await admin.context.close();
    }
  });

  test('a new team space starts with sharing off until its owner turns it on', async ({
    page,
    browserName,
  }) => {
    const name = `Rules team ${browserName} ${Date.now().toString(36)}`;
    await page.goto('/files');
    await page.getByRole('button', { name: 'New team space' }).click();
    await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill(name);
    await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click();
    await expect(page.getByRole('link', { name, exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await newFolder(page, 'Handouts');
    let share = await openShare(page, 'Handouts');
    await expect(
      share.getByText(
        'Sharing with people and groups is turned off in this space. Its owners can turn it on in space settings.',
      ),
    ).toBeVisible();
    await expect(share.getByText(/Public links are turned off in this space/)).toBeVisible();
    await shot(page, 'share-dialog-team-off', browserName);
    await page.keyboard.press('Escape');

    await page.getByRole('link', { name: `Settings for ${name}` }).click();
    const sharing = page.getByRole('region', { name: 'Sharing' });
    const links = sharing.getByRole('checkbox', { name: /Public links/ });
    await expect(links).not.toBeChecked();
    await expect(sharing.getByRole('checkbox', { name: /Share with people/ })).not.toBeChecked();
    await links.check();
    await expect(toast(page, 'Public links are on')).toBeVisible();
    await expect(links).toBeChecked();
    await shot(page, 'space-settings', browserName);

    await page.locator('.sidebar').getByRole('link', { name, exact: true }).click();
    share = await openShare(page, 'Handouts');
    await expect(share.getByRole('button', { name: 'Create public link' })).toBeVisible();
    await expect(share.getByText(/Sharing with people and groups is turned off/)).toBeVisible();
    await page.keyboard.press('Escape');

    // Clean up.
    await page.getByRole('link', { name: `Settings for ${name}` }).click();
    await page.getByRole('button', { name: 'Delete space…' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Type the space’s name to confirm').fill(name);
    await dialog.getByRole('button', { name: 'Delete space' }).click();
    await expect(page).toHaveURL(/\/files/);
  });
});
