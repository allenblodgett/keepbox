import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

test.use({ storageState: STORAGE_STATE });

function uniqueFixture(name: string, as: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-e2e-dup-'));
  const path = join(dir, as);
  writeFileSync(
    path,
    Buffer.concat([readFileSync(join(import.meta.dirname, 'fixtures', name)), randomBytes(16)]),
  );
  return path;
}
const tile = (page: Page, name: string) =>
  page.locator('.ph-tile', { has: page.getByRole('button', { name: new RegExp(`^${name}`) }) });

/**
 * Near-duplicates (CLOUD-26): a picture and a smaller re-saved copy of it
 * are found as one group, the bigger one suggested to keep; "Not duplicates"
 * is remembered. (Other tests share this account, so the group may hold
 * more copies of the same fixture.)
 */
test('a resized copy shows up as a duplicate of the original', async ({ page, browserName }) => {
  test.setTimeout(120_000);
  const tag = `${browserName}-${randomBytes(3).toString('hex')}`;
  const big = `road-${tag}.png`;
  const small = `road-${tag}-small.jpg`;
  await page.goto('/photos');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await (
    await chooser
  ).setFiles([
    uniqueFixture('desert-road.png', big),
    uniqueFixture('desert-road-small.jpg', small),
  ]);
  await expect(page.locator('.upload-panel')).toContainText('2 uploads complete');
  await expect(async () => {
    await page.reload();
    for (const n of [big, small])
      await expect(tile(page, n).locator('img')).toHaveAttribute('src', /rendition\/thumb/, {
        timeout: 2_000,
      });
  }).toPass({ timeout: 60_000 });

  await page
    .getByRole('navigation', { name: 'Photos' })
    .getByRole('link', { name: 'Duplicates' })
    .click();
  const group = page
    .getByRole('list', { name: 'Duplicate groups' })
    .getByRole('listitem')
    .filter({ hasText: small });
  await expect(group).toHaveCount(1);
  await expect(group).toContainText(big);
  // The small copy isn't the one suggested to keep.
  const smallItem = group.locator('figure', { hasText: small });
  await expect(smallItem.getByText('Best quality')).toHaveCount(0);
  await expect(smallItem.getByLabel('Keep')).not.toBeChecked();
  await expect(group.locator('figure').first().getByText('Best quality')).toBeVisible();

  await group.getByRole('button', { name: 'Not duplicates' }).click();
  await expect(page.locator('.toast', { hasText: 'won’t be suggested again' })).toBeVisible();
  await expect(
    page
      .getByRole('list', { name: 'Duplicate groups' })
      .getByRole('listitem')
      .filter({ hasText: small }),
  ).toHaveCount(0);
});
