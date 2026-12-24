import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

/**
 * A copy of a fixture with unique bytes appended after the PNG's end marker
 * (browsers and decoders ignore them). The library holds each content once,
 * so every run needs content of its own.
 */
function uniqueFixture(name: string, as: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-e2e-photos-'));
  const path = join(dir, as);
  writeFileSync(
    path,
    Buffer.concat([readFileSync(join(import.meta.dirname, 'fixtures', name)), randomBytes(16)]),
  );
  return path;
}
const toast = (page: Page, text: string | RegExp) => page.locator('.toast', { hasText: text });
const tile = (page: Page, name: string) =>
  page.locator('.ph-tile', { has: page.getByRole('button', { name: new RegExp(`^${name}`) }) });

test.use({ storageState: STORAGE_STATE });

/**
 * The photo library end to end (CLOUD-25), against the running dev stack:
 * upload in Photos → the worker reads metadata and renders thumbnails → the
 * photos open in the viewer, go into albums and the trash.
 */
test('photos uploaded in Photos get thumbnails and can be organised', async ({
  page,
  browserName,
}) => {
  // Both browsers' runs share one account: give each its own names.
  const desert = `desert-road-${browserName}.png`;
  const mountain = `mountain-morning-${browserName}.png`;
  test.setTimeout(120_000);
  // Upload straight into Photos (Photos is its own app, separate from Files).
  await page.goto('/photos');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await (
    await chooser
  ).setFiles([
    uniqueFixture('desert-road.png', desert),
    uniqueFixture('mountain-morning.png', mountain),
  ]);
  await expect(page.locator('.upload-panel')).toContainText('2 uploads complete');

  // The worker reads their metadata and renders WebP thumbnails.
  await expect(async () => {
    await page.reload();
    await expect(tile(page, desert).locator('img')).toHaveAttribute('src', /rendition\/thumb\?v=/, {
      timeout: 2_000,
    });
    await expect(tile(page, mountain).locator('img')).toHaveAttribute(
      'src',
      /rendition\/thumb\?v=/,
      { timeout: 2_000 },
    );
  }).toPass({ timeout: 60_000 });
  // Nothing appeared in Files.
  await page.goto('/files');
  await expect(page.locator('.tile', { hasText: desert })).toHaveCount(0);
  await page.goto('/photos');

  // Open, see the details, favorite it.
  await tile(page, desert)
    .getByRole('button', { name: new RegExp(`^${desert}`) })
    .click();
  const viewer = page.getByRole('dialog', { name: desert });
  await expect(viewer.locator('.viewer-stage img')).toHaveJSProperty('complete', true);
  if (!(await viewer.getByRole('complementary', { name: 'Details' }).isVisible())) {
    await viewer.getByRole('button', { name: 'Info' }).click();
  }
  await expect(viewer.getByRole('complementary', { name: 'Details' })).toContainText(desert);
  await viewer.getByRole('button', { name: 'Add to favorites' }).click();
  await expect(viewer.getByRole('button', { name: 'Remove from favorites' })).toBeVisible();
  await viewer.getByRole('radio', { name: '4 stars' }).click();
  await expect(viewer.getByRole('radio', { name: '4 stars' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await page.keyboard.press('Escape');

  await page.getByRole('link', { name: 'Favorites' }).click();
  await expect(tile(page, desert)).toBeVisible();
  await expect(tile(page, mountain)).toHaveCount(0);

  // Select both in the timeline and make an album.
  await page.getByRole('link', { name: 'Timeline' }).click();
  await tile(page, desert).getByRole('checkbox').click();
  await tile(page, mountain).getByRole('checkbox').click();
  await page.getByRole('button', { name: 'Add to album' }).click();
  const album = `E2E Trip ${browserName}`;
  await page.getByRole('dialog').getByLabel('New album name').fill(album);
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click();
  await expect(toast(page, `Created “${album}” with 2 items`)).toBeVisible();

  await page.getByRole('link', { name: 'Albums' }).click();
  await page.getByRole('link', { name: new RegExp(album) }).click();
  await expect(page.getByRole('textbox', { name: 'Album title' })).toHaveValue(album);
  await expect(page.locator('.ph-tile')).toHaveCount(2);

  // Trash one from the timeline: it leaves the album view too; restore brings it back.
  await page.getByRole('link', { name: 'Timeline' }).click();
  await tile(page, mountain).getByRole('checkbox').click();
  await page.getByRole('button', { name: 'Trash' }).click();
  await expect(toast(page, 'Moved 1 item to the trash')).toBeVisible();
  await expect(tile(page, mountain)).toHaveCount(0);
  await page.getByRole('link', { name: 'Trash' }).last().click();
  await tile(page, mountain).getByRole('checkbox').click();
  await page.getByRole('button', { name: 'Restore' }).click();
  await expect(toast(page, 'Restored 1 item')).toBeVisible();
  await page.getByRole('link', { name: 'Timeline' }).click();
  await expect(tile(page, mountain)).toBeVisible();
});

test('files bigger than 10 MB upload in resumable parts, to Photos and to Files', async ({
  page,
  browserName,
}) => {
  test.setTimeout(120_000);
  // A real PNG followed by 12 MB of padding: well past the dev proxy's 10 MB body limit.
  const dir = mkdtempSync(join(tmpdir(), 'cloud-e2e-big-'));
  const big = join(dir, `big-${browserName}.png`);
  writeFileSync(
    big,
    Buffer.concat([
      readFileSync(join(import.meta.dirname, 'fixtures', 'desert-road.png')),
      randomBytes(12 * 1024 * 1024),
    ]),
  );

  await page.goto('/photos');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await (await chooser).setFiles(big);
  await expect(page.locator('.upload-panel')).toContainText('1 upload complete', {
    timeout: 60_000,
  });
  await expect(async () => {
    await page.reload();
    await expect(tile(page, `big-${browserName}.png`)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });

  await page.goto('/files');
  const fileChooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Upload files' }).click();
  await (await fileChooser).setFiles(big);
  await expect(page.locator('.upload-panel')).toContainText('1 upload complete', {
    timeout: 60_000,
  });
  await expect(page.locator('.tile', { hasText: `big-${browserName}.png` })).toBeVisible();
});
