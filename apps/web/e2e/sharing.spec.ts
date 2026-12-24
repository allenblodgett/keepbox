import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

const fixture = (name: string) => join(import.meta.dirname, 'fixtures', name);
const tile = (page: Page, name: string) => page.locator('.tile', { hasText: name });

test.use({ storageState: STORAGE_STATE });

async function folderWithPhotos(page: Page, name: string) {
  await page.goto('/files');
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New folder' }).click();
  await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Create' }).click();
  await tile(page, name).click();
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Upload files' }).click();
  await (await chooser).setFiles([fixture('desert-road.png'), fixture('mountain-morning.png')]);
  await expect(tile(page, 'mountain-morning.png')).toBeVisible();
  await page.getByRole('link', { name: 'My files' }).click();
  await expect(tile(page, name)).toBeVisible();
}

async function createLink(
  page: Page,
  folder: string,
  options: { scope?: RegExp; password?: string } = {},
) {
  await tile(page, folder).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Share…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Create public link' }).click();
  if (options.scope) await dialog.getByLabel(options.scope).check();
  if (options.password) await dialog.getByLabel('Password (optional)').fill(options.password);
  await dialog.getByRole('button', { name: 'Create link' }).click();
  const url = await dialog.getByLabel('New link').inputValue();
  expect(url).toMatch(/\/s\/[A-Za-z0-9_-]{43}$/);
  return { dialog, url };
}

test('a password-protected link shows the folder to strangers, with the photo viewer', async ({
  page,
  browser,
  browserName,
}) => {
  const folder = `Holiday ${browserName}`;
  await folderWithPhotos(page, folder);
  const { dialog, url } = await createLink(page, folder, { password: 'sunny-days' });
  await expect(dialog.locator('.share-list').last()).toContainText('Password');

  // A stranger: fresh browser context, no account, no cookies.
  const stranger = await (await browser.newContext()).newPage();
  await stranger.goto(url);
  await expect(stranger.getByRole('heading', { name: folder })).toBeVisible();
  await stranger.getByLabel('Password').fill('wrong');
  await stranger.getByRole('button', { name: 'Open' }).click();
  await expect(stranger.locator('.alert.error')).toContainText('Wrong password');
  await stranger.getByLabel('Password').fill('sunny-days');
  await stranger.getByRole('button', { name: 'Open' }).click();

  await expect(stranger.locator('.crumbs [aria-current="page"]')).toHaveText(folder);
  await expect(tile(stranger, 'desert-road.png').locator('img')).toHaveJSProperty('complete', true);
  await expect(stranger.getByRole('link', { name: 'Download all' })).toBeVisible();
  await tile(stranger, 'desert-road.png').click();
  await expect(stranger.locator('.viewer .counter')).toHaveText('1 of 2');
  await stranger.keyboard.press('ArrowRight');
  await expect(stranger.locator('.viewer img')).toHaveAttribute('alt', 'mountain-morning.png');
  await expect(stranger.getByRole('button', { name: 'Version history' })).toHaveCount(0);
  await stranger.context().close();
});

test('a file drop lets strangers upload without seeing the folder, until it’s turned off', async ({
  page,
  browser,
  browserName,
}) => {
  const folder = `Inbox ${browserName}`;
  await folderWithPhotos(page, folder);
  const { dialog, url } = await createLink(page, folder, { scope: /Upload only/ });

  const stranger = await (await browser.newContext()).newPage();
  await stranger.goto(url);
  await expect(stranger.getByRole('heading', { name: `Send files to “${folder}”` })).toBeVisible();
  await expect(stranger.locator('.tile')).toHaveCount(0); // nothing in the folder is visible
  const chooser = stranger.waitForEvent('filechooser');
  await stranger.getByRole('button', { name: 'Choose files' }).click();
  await (await chooser).setFiles(fixture('meeting-notes.txt'));
  await expect(stranger.locator('.upload-panel')).toContainText('1 upload complete');

  // The owner sees it.
  await dialog.getByRole('button', { name: 'Close' }).click();
  await tile(page, folder).click();
  await expect(tile(page, 'meeting-notes.txt')).toBeVisible();

  // Turning the link off works immediately.
  await page.getByRole('link', { name: 'My files' }).click();
  await tile(page, folder).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Share…' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Turn off' }).click();
  await expect(page.locator('.toast', { hasText: 'Link turned off' })).toBeVisible();
  await stranger.reload();
  await expect(stranger.getByRole('heading', { name: 'Link unavailable' })).toBeVisible();
  await stranger.context().close();
});

test('folders download as a zip', async ({ page, browserName }) => {
  const folder = `Zip me ${browserName}`;
  await folderWithPhotos(page, folder);
  await tile(page, folder).click({ button: 'right' });
  const download = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Download as zip' }).click();
  expect((await download).suggestedFilename()).toBe(`${folder}.zip`);
});
