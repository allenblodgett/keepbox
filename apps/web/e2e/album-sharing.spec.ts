import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

function uniqueFixture(name: string, as: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-e2e-album-'));
  const path = join(dir, as);
  writeFileSync(
    path,
    Buffer.concat([readFileSync(join(import.meta.dirname, 'fixtures', name)), randomBytes(16)]),
  );
  return path;
}
const tile = (page: Page, name: string) =>
  page.locator('.ph-tile', { has: page.getByRole('button', { name: new RegExp(`^${name}`) }) });

test.use({ storageState: STORAGE_STATE });

/**
 * Album sharing (CLOUD-26): an album is private until shared; a public link
 * with a password shows strangers that album, and only it, as a gallery.
 */
test('an album shared by link opens as a gallery for strangers, until turned off', async ({
  page,
  browser,
  browserName,
}) => {
  test.setTimeout(120_000);
  const tag = `${browserName}-${randomBytes(3).toString('hex')}`;
  const names = [`dunes-${tag}.png`, `peaks-${tag}.png`];
  const album = `Trip ${tag}`;

  await page.goto('/photos');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await (
    await chooser
  ).setFiles([
    uniqueFixture('desert-road.png', names[0]!),
    uniqueFixture('mountain-morning.png', names[1]!),
  ]);
  await expect(page.locator('.upload-panel')).toContainText('2 uploads complete');
  await expect(async () => {
    await page.reload();
    for (const n of names)
      await expect(tile(page, n).locator('img')).toHaveAttribute('src', /rendition\/thumb/, {
        timeout: 2_000,
      });
  }).toPass({ timeout: 60_000 });

  // Download the selection (originals, as a zip).
  for (const n of names) await tile(page, n).getByRole('checkbox').check();
  const selection = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download', exact: true }).click();
  expect((await selection).suggestedFilename()).toBe('2 items.zip');

  // Put both in a new album.
  await page.getByRole('button', { name: 'Add to album' }).click();
  await page.getByLabel('New album name').fill(album);
  await page.getByRole('button', { name: 'Create' }).click();
  await page
    .getByRole('navigation', { name: 'Photos' })
    .getByRole('link', { name: 'Albums' })
    .click();
  const card = page.getByRole('link', { name: new RegExp(album) });
  await expect(card).toBeVisible();
  await expect(card.locator('.card-badge')).toHaveCount(0); // private by default
  await card.click();
  const albumZip = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download' }).click();
  expect((await albumZip).suggestedFilename()).toBe(`${album}.zip`);

  // Share it by link, with a password.
  await page.getByRole('button', { name: 'Share' }).click();
  const dialog = page.getByRole('dialog', { name: `Share “${album}”` });
  await expect(dialog.getByLabel('Add people or groups')).toBeVisible();
  await dialog.getByRole('button', { name: 'Create public link' }).click();
  await expect(dialog.getByLabel('Upload only (file drop)')).toHaveCount(0); // albums: view only
  await dialog.getByLabel('Password (optional)').fill('sand-and-snow');
  await dialog.getByRole('button', { name: 'Create link' }).click();
  const url = await dialog.getByLabel('New link').inputValue();
  expect(url).toMatch(/\/s\/[A-Za-z0-9_-]{43}$/);
  await page.keyboard.press('Escape');

  // A stranger: no account, no cookies.
  const stranger = await (await browser.newContext()).newPage();
  await stranger.goto(url);
  await expect(stranger.getByRole('heading', { name: album })).toBeVisible();
  await stranger.getByLabel('Password').fill('sand-and-snow');
  await stranger.getByRole('button', { name: 'Open' }).click();
  const gallery = stranger.getByRole('list', { name: album });
  await expect(gallery.getByRole('listitem')).toHaveCount(2);
  await expect(gallery.locator('img').first()).toHaveJSProperty('complete', true);
  await expect(stranger.getByRole('link', { name: 'Download all' })).toHaveAttribute(
    'href',
    /\/album\/archive$/,
  );
  await gallery.getByRole('button').first().click();
  await expect(stranger.locator('.viewer .counter')).toHaveText('1 of 2');
  const first = await stranger.locator('.viewer img').getAttribute('alt');
  await stranger.keyboard.press('ArrowRight');
  await expect(stranger.locator('.viewer .counter')).toHaveText('2 of 2');
  const second = await stranger.locator('.viewer img').getAttribute('alt');
  expect([first, second].sort()).toEqual([...names].sort());
  await stranger.keyboard.press('Escape');

  // The album now shows as shared; turning the link off ends access.
  await page
    .getByRole('navigation', { name: 'Photos' })
    .getByRole('link', { name: 'Albums' })
    .click();
  await expect(card.locator('.card-badge')).toHaveText(/Shared/);
  await card.click();
  await page.getByRole('button', { name: 'Share' }).click();
  await dialog.getByRole('button', { name: 'Turn off' }).click();
  await expect(dialog.getByRole('button', { name: 'Turn off' })).toHaveCount(0);
  await stranger.reload();
  await expect(stranger.getByRole('heading', { name: 'Link unavailable' })).toBeVisible();
  await stranger.context().close();
});
