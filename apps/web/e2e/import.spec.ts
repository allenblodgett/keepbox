import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

test.use({ storageState: STORAGE_STATE });

const fixture = (name: string) =>
  Buffer.concat([readFileSync(join(import.meta.dirname, 'fixtures', name)), randomBytes(16)]);
const toast = (page: Page, text: string | RegExp) => page.locator('.toast', { hasText: text });
const albumCards = (page: Page, title: string) =>
  page.getByRole('list', { name: 'Albums' }).getByRole('link', { name: new RegExp(`^${title}`) });

/**
 * Bulk import (CLOUD-26): whole folders into Photos, one album per folder,
 * and importing the same folders again changes nothing.
 */
test('uploading folders makes an album per folder, and doing it again adds nothing', async ({
  page,
  browserName,
}) => {
  test.setTimeout(120_000);
  const tag = `${browserName}-${randomBytes(3).toString('hex')}`;
  const root = join(mkdtempSync(join(tmpdir(), 'cloud-e2e-folders-')), `Trip ${tag}`);
  for (const [day, files] of [
    [`Coast ${tag}`, ['a.png', 'b.png']],
    [`Hills ${tag}`, ['c.png']],
  ] as const) {
    mkdirSync(join(root, day), { recursive: true });
    files.forEach((f, i) =>
      writeFileSync(
        join(root, day, f),
        fixture(i % 2 ? 'mountain-morning.png' : 'desert-road.png'),
      ),
    );
  }
  writeFileSync(join(root, 'notes.txt'), 'packing list');

  const uploadFolder = async () => {
    await page.goto('/photos');
    await page.getByLabel('Upload a folder').setInputFiles(root);
    const dialog = page.getByRole('dialog', { name: `Upload “Trip ${tag}”` });
    await expect(dialog).toContainText('3 photos and videos in 2 folders');
    await expect(dialog).toContainText('1 other file left out');
    await expect(dialog.getByLabel('Make an album for each folder')).toBeChecked();
    await dialog.getByRole('button', { name: 'Upload' }).click();
    await expect(toast(page, `“Coast ${tag}”`)).toBeVisible({ timeout: 60_000 });
  };

  await uploadFolder();
  await expect(page.locator('.upload-panel')).toContainText('3 uploads complete');
  await page
    .getByRole('navigation', { name: 'Photos' })
    .getByRole('link', { name: 'Albums' })
    .click();
  await expect(albumCards(page, `Coast ${tag}`)).toContainText('2 items');
  await expect(albumCards(page, `Hills ${tag}`)).toContainText('1 item');

  // Again: every picture is already there, the same albums are used, nothing doubles.
  await uploadFolder();
  await expect(page.locator('.upload-panel')).toContainText('Already in your library');
  await page
    .getByRole('navigation', { name: 'Photos' })
    .getByRole('link', { name: 'Albums' })
    .click();
  await expect(albumCards(page, `Coast ${tag}`)).toHaveCount(1);
  await expect(albumCards(page, `Coast ${tag}`)).toContainText('2 items');
});

test('“Add to Photos” brings a folder from Files into the library, once', async ({
  page,
  browserName,
}) => {
  test.setTimeout(120_000);
  const tag = `${browserName}-${randomBytes(3).toString('hex')}`;
  const folder = `Shoot ${tag}`;
  const dir = mkdtempSync(join(tmpdir(), 'cloud-e2e-files-'));
  const pics = ['one.png', 'two.png'].map((n, i) => {
    const p = join(dir, `${tag}-${n}`);
    writeFileSync(p, fixture(i ? 'mountain-morning.png' : 'desert-road.png'));
    return p;
  });
  const tile = (name: string) => page.locator('.tile', { hasText: name });

  await page.goto('/files');
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New folder' }).click();
  await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill(folder);
  await page.getByRole('button', { name: 'Create' }).click();
  await tile(folder).click();
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Upload files' }).click();
  await (await chooser).setFiles(pics);
  await expect(tile(`${tag}-two.png`)).toBeVisible();
  await page.getByRole('link', { name: 'My files' }).click();

  const addToPhotos = async () => {
    await tile(folder).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Add to Photos…' }).click();
    const dialog = page.getByRole('dialog', { name: `Add “${folder}” to Photos` });
    await expect(dialog.getByLabel('Make an album for each folder')).toBeChecked();
    await dialog.getByRole('button', { name: 'Add to Photos' }).click();
    return dialog;
  };
  let dialog = await addToPhotos();
  await expect(dialog.getByRole('status')).toContainText('2 items added');
  await expect(dialog.getByRole('status')).toContainText(`${folder} (new)`);
  await dialog.getByRole('button', { name: 'Done' }).click();

  dialog = await addToPhotos();
  await expect(dialog.getByRole('status')).toContainText('0 items added · 2 already in Photos');
  await dialog.getByRole('link', { name: 'Open Photos' }).click();
  await page
    .getByRole('navigation', { name: 'Photos' })
    .getByRole('link', { name: 'Albums' })
    .click();
  await expect(albumCards(page, folder)).toContainText('2 items');
});
