import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

/** Thumbnails in Files (CLOUD-59): photos, and document pages through the office server. */
test.use({ storageState: STORAGE_STATE });
const OFFICE = 'http://127.0.0.1:9980';

test('photos and documents show previews in the grid; other files keep their icons', async ({
  page,
}) => {
  await page.goto('/files');
  const origin = new URL(page.url()).origin;
  const [space] = (
    (await (await page.request.get('/api/v1/spaces')).json()) as { id: string; kind: string }[]
  ).filter((s) => s.kind === 'personal');
  const { id: folderId } = (await (
    await page.request.post('/api/v1/files/folders', {
      data: { spaceId: space!.id, name: `Thumbnails ${randomBytes(2).toString('hex')}` },
      headers: { origin },
    })
  ).json()) as { id: string };
  const put = (name: string, data: Buffer | string) =>
    page.request.put(
      `/api/v1/files/content?spaceId=${space!.id}&parentId=${folderId}&name=${name}`,
      {
        data,
        headers: { origin, 'content-type': 'application/octet-stream' },
      },
    );

  // A 1600×1200 JPEG, drawn by the browser.
  const photo = Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 1600;
      canvas.height = 1200;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#1f8a70';
      ctx.fillRect(0, 0, 1600, 1200);
      ctx.fillStyle = '#f2c14e';
      ctx.beginPath();
      ctx.arc(800, 700, 260, 0, Math.PI * 2);
      ctx.fill();
      return canvas.toDataURL('image/jpeg', 0.9).split(',')[1]!;
    }),
    'base64',
  );
  await put('sunset.jpg', photo);
  await put('notes.txt', 'just text');
  const officeUp = await fetch(`${OFFICE}/hosting/discovery`)
    .then((r) => r.ok)
    .catch(() => false);
  if (officeUp) {
    const form = new FormData();
    form.append('data', new Blob(['Quarterly report\n\nRevenue grew.']), 'report.txt');
    const pdf = Buffer.from(
      await (
        await fetch(`${OFFICE}/cool/convert-to/pdf`, { method: 'POST', body: form })
      ).arrayBuffer(),
    );
    await put('report.pdf', pdf);
  }

  await page.goto(`/files?folder=${folderId}`);
  const thumb = (name: string) => page.locator('.tile', { hasText: name }).locator('img');
  await expect(thumb('sunset.jpg')).toHaveJSProperty('complete', true);
  expect(await thumb('sunset.jpg').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(512);
  if (officeUp) {
    await expect
      .poll(() => thumb('report.pdf').evaluate((img: HTMLImageElement) => img.naturalHeight), {
        timeout: 30_000,
      })
      .toBeGreaterThan(400);
  }
  await expect(thumb('notes.txt')).toHaveCount(0);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });

  await page.request.post(`/api/v1/files/${folderId}/trash`, { headers: { origin } });
});
