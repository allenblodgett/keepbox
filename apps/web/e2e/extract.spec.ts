import { randomBytes } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

/**
 * Unzipping built in (CLOUD-51): "Extract here" runs on the server, shows
 * progress, and the contents appear in the open folder by themselves.
 */

function makeZip(entries: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const packed = deflateRawSync(e.data);
    const name = Buffer.from(e.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(e.data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, packed);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc32(e.data), 16);
    c.writeUInt32LE(packed.length, 20);
    c.writeUInt32LE(e.data.length, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, name);
    offset += 30 + name.length + packed.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

const tile = (page: Page, name: string) => page.locator('.tile', { hasText: name });

test.use({ storageState: STORAGE_STATE });

test('a zip is extracted on the server and its contents appear without reloading', async ({
  page,
  baseURL,
  browserName,
}) => {
  const origin = new URL(baseURL!).origin;
  const [space] = (
    (await (await page.request.get('/api/v1/spaces')).json()) as { id: string; kind: string }[]
  ).filter((s) => s.kind === 'personal');
  const folder = `Unzip ${browserName} ${randomBytes(2).toString('hex')}`;
  const { id: folderId } = (await (
    await page.request.post('/api/v1/files/folders', {
      data: { spaceId: space!.id, name: folder },
      headers: { origin },
    })
  ).json()) as { id: string };
  const zip = makeZip([
    ...Array.from({ length: 30 }, (_, i) => ({
      name: `Shoot/frame-${String(i + 1).padStart(2, '0')}.raw`,
      data: randomBytes(60_000),
    })),
    { name: 'Shoot/notes.txt', data: Buffer.from('Golden hour, 6:40pm') },
    { name: '__MACOSX/Shoot/._notes.txt', data: Buffer.from('junk') },
  ]);
  const up = await page.request.put(
    `/api/v1/files/content?spaceId=${space!.id}&parentId=${folderId}&name=Shoot.zip`,
    { data: zip, headers: { origin, 'content-type': 'application/zip' } },
  );
  expect(up.ok(), await up.text()).toBe(true);

  await page.goto(`/files?folder=${folderId}`);
  await tile(page, 'Shoot.zip').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Extract here' }).click();

  // Progress, then done; the new folder shows up on its own.
  const tray = page.getByRole('region', { name: 'Extractions' });
  await expect(tray).toBeVisible();
  await expect(tray).toContainText('1 extraction finished', { timeout: 30_000 });
  await expect(tray).toContainText('31 items'); // the __MACOSX clutter isn't counted
  await expect(tile(page, 'Shoot').first()).toBeVisible();
  await expect(page.locator('.tile.folder', { hasText: 'Shoot' })).toHaveCount(1);

  // Straight to the contents: the archive's own "Shoot" folder, 30 frames and the notes.
  await tray.getByRole('button', { name: 'Open Shoot.zip folder' }).click();
  const crumbs = page.locator('.crumbs li');
  await expect(crumbs).toHaveCount(3); // My files › folder › Shoot (the new folder)
  await page.locator('.tile.folder', { hasText: 'Shoot' }).click();
  await expect(crumbs).toHaveCount(4); // …› Shoot (inside the archive)
  await expect(page.locator('.tile')).toHaveCount(31);
  await expect(tile(page, 'notes.txt')).toBeVisible();
  await expect(tile(page, '._notes.txt')).toHaveCount(0);
});
