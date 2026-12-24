import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

const fixture = (name: string) => join(import.meta.dirname, 'fixtures', name);

const tile = (page: Page, name: string) => page.locator('.tile', { hasText: name });

/** Each test starts in a fresh, uniquely named folder so runs never collide. */
async function freshFolder(page: Page, name: string) {
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New folder' }).click();
  await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Create' }).click();
  await tile(page, name).click();
  await expect(page.locator('.crumbs [aria-current="page"]')).toHaveText(name);
}

async function upload(page: Page, ...files: string[]) {
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Upload files' }).click();
  await (await chooser).setFiles(files.map(fixture));
  for (const f of files) await expect(tile(page, f)).toBeVisible();
}

test.use({ storageState: STORAGE_STATE });

test.beforeEach(async ({ page }) => {
  await page.goto('/files');
});

test('signing in lands in My files', async ({ page }) => {
  await expect(page.locator('.crumbs [aria-current="page"]')).toHaveText('My files');
  await expect(page.getByRole('link', { name: 'My files' })).toHaveAttribute(
    'aria-current',
    'page',
  );
});

test('photos show thumbnails and open in the viewer, stepping with the arrow keys', async ({
  page,
  browserName,
}) => {
  await freshFolder(page, `Photos ${browserName}`);
  await upload(page, 'desert-road.png', 'mountain-morning.png');
  await expect(tile(page, 'desert-road.png').locator('img')).toHaveJSProperty('complete', true);

  await tile(page, 'desert-road.png').click();
  const viewer = page.locator('.viewer');
  await expect(viewer).toBeVisible();
  await expect(viewer.locator('.counter')).toHaveText('1 of 2');
  await expect(viewer.locator('img')).toHaveAttribute('alt', 'desert-road.png');
  await page.keyboard.press('ArrowRight');
  await expect(viewer.locator('.counter')).toHaveText('2 of 2');
  await expect(viewer.locator('img')).toHaveAttribute('alt', 'mountain-morning.png');
  await page.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
  await expect(page.locator('.selection-bar')).toBeHidden(); // clicking opened; it didn't select
});

test('only checkboxes select; the selection bar acts on them', async ({ page, browserName }) => {
  await freshFolder(page, `Select ${browserName}`);
  await upload(page, 'meeting-notes.txt', 'desert-road.png');
  await tile(page, 'meeting-notes.txt').hover();
  await tile(page, 'meeting-notes.txt').locator('.check').click();
  await expect(page.locator('.selection-bar')).toContainText('1 selected');
  await expect(page.locator('.viewer')).toBeHidden();
  await page.getByRole('button', { name: 'Clear selection' }).click();
  await expect(page.locator('.selection-bar')).toBeHidden();
});

test('dragging a file onto a folder moves it, and Undo puts it back', async ({
  page,
  browserName,
}) => {
  await freshFolder(page, `Drag ${browserName}`);
  await upload(page, 'desert-road.png');
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New folder' }).click();
  await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill('Inbox');
  await page.getByRole('button', { name: 'Create' }).click();

  await tile(page, 'desert-road.png').dragTo(tile(page, 'Inbox'));
  await expect(page.locator('.toast')).toContainText('Moved “desert-road.png”');
  await expect(tile(page, 'desert-road.png')).toBeHidden();
  await page.locator('.toast').getByRole('button', { name: 'Undo' }).click();
  await expect(tile(page, 'desert-road.png')).toBeVisible();
});

test('rename, trash with Undo, and restore from the trash', async ({ page, browserName }) => {
  const folder = `Lifecycle ${browserName}`;
  await freshFolder(page, folder);
  await upload(page, 'meeting-notes.txt');

  // From the item's "…" menu: just the rename, the file doesn't open as well.
  await tile(page, 'meeting-notes.txt').hover();
  await page.getByRole('button', { name: 'Actions for meeting-notes.txt' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await expect(page).not.toHaveURL(/[?&](view|preview|file)=/);
  await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill('notes-final.txt');
  await page.getByRole('button', { name: 'Rename' }).click();
  await expect(tile(page, 'notes-final.txt')).toBeVisible();

  await tile(page, 'notes-final.txt').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to trash' }).click();
  await expect(tile(page, 'notes-final.txt')).toBeHidden();
  await page.locator('.toast').getByRole('button', { name: 'Undo' }).click();
  await expect(tile(page, 'notes-final.txt')).toBeVisible();

  await tile(page, 'notes-final.txt').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to trash' }).click();
  await expect(tile(page, 'notes-final.txt')).toBeHidden(); // wait for the move to finish
  await page.getByRole('link', { name: 'Trash' }).click();
  await tile(page, 'notes-final.txt').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Restore' }).click();
  await expect(page.locator('.toast', { hasText: '“notes-final.txt” restored' })).toBeVisible();
  await expect(tile(page, 'notes-final.txt')).toBeHidden(); // gone from the trash
  await page.getByRole('link', { name: 'My files' }).click();
  await tile(page, folder).click();
  await expect(tile(page, 'notes-final.txt')).toBeVisible(); // back where it was
});

test('PDFs render in the viewer with pdf.js', async ({ page, browserName }) => {
  await freshFolder(page, `PDF ${browserName}`);
  await upload(page, 'quarterly-report.pdf');
  await tile(page, 'quarterly-report.pdf').click();
  await expect(page.locator('.viewer .pdf-pages canvas')).toHaveCount(1);
  await expect(page.locator('.viewer canvas')).toHaveAttribute('aria-label', /page 1 of 1/);
});

test('uploads three files at a time; the rest wait their turn', async ({ page, browserName }) => {
  await freshFolder(page, `Queue ${browserName}`);
  // Hold every upload request until released, to see how many are in flight.
  let inFlight = 0;
  let most = 0;
  const held: (() => void)[] = [];
  await page.route('**/api/v1/files/content?*', async (route) => {
    inFlight++;
    most = Math.max(most, inFlight);
    await new Promise<void>((r) => held.push(r));
    inFlight--;
    await route.continue();
  });
  const files = Array.from({ length: 7 }, (_, i) => ({
    name: `queued-${i + 1}.txt`,
    mimeType: 'text/plain',
    buffer: Buffer.from(`file ${i + 1}\n`),
  }));
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Upload files' }).click();
  await (await chooser).setFiles(files);

  const panel = page.locator('.upload-panel');
  await expect(panel).toContainText('Uploading 7 items');
  await expect.poll(() => held.length).toBe(3);
  await expect(panel.locator('li', { hasText: 'queued-7.txt' })).toContainText('Waiting');
  await expect(panel.getByText(/^Waiting/)).toHaveCount(4);

  // Release requests as they arrive until all seven are through.
  for (let released = 0; released < 7; released++) {
    await expect.poll(() => held.length).toBeGreaterThan(0);
    held.shift()!();
  }
  await expect(panel).toContainText('7 uploads complete');
  expect(most).toBe(3);
  for (const f of files) await expect(tile(page, f.name)).toBeVisible();
});
