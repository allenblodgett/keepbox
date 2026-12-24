import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

test.use({ storageState: STORAGE_STATE, viewport: { width: 1200, height: 420 } });

/** The selection bar stays at the top of the page while you scroll the library. */
test('photos: the selection bar stays in view while scrolling', async ({ page }) => {
  test.setTimeout(120_000);
  // Enough photos for the page to scroll (each with bytes of its own).
  const dir = mkdtempSync(join(tmpdir(), 'cloud-e2e-sel-'));
  const files = Array.from({ length: 12 }, (_, i) => {
    const path = join(dir, `scroll-${i}.png`);
    writeFileSync(
      path,
      Buffer.concat([
        readFileSync(join(import.meta.dirname, 'fixtures', 'mountain-morning.png')),
        randomBytes(16),
      ]),
    );
    return path;
  });
  await page.goto('/photos');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await (await chooser).setFiles(files);
  await expect(page.locator('.upload-panel')).toContainText('12 uploads complete', {
    timeout: 60_000,
  });
  await page.reload();
  const tiles = page.locator('.ph-tile');
  await expect(tiles.first()).toBeVisible({ timeout: 30_000 });
  await tiles.first().hover();
  await tiles.first().locator('.ph-check').click();
  const bar = page.getByRole('toolbar', { name: 'Selection' });
  await expect(bar).toBeVisible();
  // Scroll a long way down: the whole page, whatever element scrolls it.
  for (let i = 0; i < 6; i++) {
    await page.mouse.move(600, 300);
    await page.mouse.wheel(0, 800);
    await page.waitForTimeout(150);
  }
  const scrolled = await page.evaluate(() => {
    const els = [document.scrollingElement, ...document.querySelectorAll('*')];
    return Math.max(...els.map((e) => (e)?.scrollTop ?? 0));
  });
  expect(scrolled, 'the page should have scrolled').toBeGreaterThan(300);
  const box = await bar.boundingBox();
  expect(box && box.y >= 0 && box.y < 120, `bar at ${box?.y}`).toBe(true);
  await expect(bar).toBeInViewport();
});
