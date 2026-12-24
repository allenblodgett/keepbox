import { randomBytes } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

/** A plain grey PNG of any size (no image library needed). */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width, 128)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test.use({ storageState: STORAGE_STATE });

test('tall (portrait) photos fit the viewer instead of overflowing it', async ({
  page,
  baseURL,
  browserName,
}) => {
  const origin = new URL(baseURL!).origin;
  const [space] = (
    (await (await page.request.get('/api/v1/spaces')).json()) as { id: string; kind: string }[]
  ).filter((s) => s.kind === 'personal');
  const { id: folderId } = (await (
    await page.request.post('/api/v1/files/folders', {
      data: {
        spaceId: space!.id,
        name: `Portraits ${browserName} ${randomBytes(2).toString('hex')}`,
      },
      headers: { origin },
    })
  ).json()) as { id: string };
  const up = await page.request.put(
    `/api/v1/files/content?spaceId=${space!.id}&parentId=${folderId}&name=portrait.png`,
    { data: png(800, 3200), headers: { origin, 'content-type': 'image/png' } },
  );
  expect(up.ok()).toBe(true);

  await page.goto(`/files?folder=${folderId}`);
  await page.locator('.tile', { hasText: 'portrait.png' }).click();
  const img = page.locator('.viewer-stage img');
  await expect(img).toHaveJSProperty('complete', true);
  const stage = (await page.locator('.viewer-stage').boundingBox())!;
  const box = (await img.boundingBox())!;
  // Whole image visible: within the stage, and scaled down (not shown at 3200px).
  expect(box.y).toBeGreaterThanOrEqual(stage.y - 1);
  expect(box.y + box.height).toBeLessThanOrEqual(stage.y + stage.height + 1);
  expect(box.height).toBeLessThan(3200);
  // The shape is kept (1:4).
  expect(Math.abs(box.height / box.width - 4)).toBeLessThan(0.05);
});
