import { crc32, deflateRawSync } from 'node:zlib';
import { schema, withSystem } from '@keepbox/db';
import { ArchiveExtractor } from '@keepbox/files';
import { createLogger } from '@keepbox/logger';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  randomIp,
  type Harness,
} from '../../../test/harness.ts';

/** Extracting zip archives on the server (CLOUD-51). */

interface ZipEntry {
  name: string;
  data?: Buffer | string;
  encrypted?: boolean;
  /** Claim this unpacked size (for zip-bomb tests). */
  claimSize?: number;
  symlink?: boolean;
}

/** A small zip writer for tests, able to write archives real tools refuse to make. */
function makeZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = Buffer.from(e.data ?? '');
    const isDir = e.name.endsWith('/');
    const packed = isDir ? raw : deflateRawSync(raw);
    const method = isDir ? 0 : 8;
    const name = Buffer.from(e.name, 'utf8');
    const flags = 0x0800 | (e.encrypted ? 1 : 0);
    const size = e.claimSize ?? raw.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, packed);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(0x0314, 4); // made by: Unix
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(flags, 8);
    c.writeUInt16LE(method, 10);
    c.writeUInt32LE(crc32(raw), 16);
    c.writeUInt32LE(packed.length, 20);
    c.writeUInt32LE(size, 24);
    c.writeUInt16LE(name.length, 28);
    const mode = e.symlink ? 0o120777 : isDir ? 0o040755 : 0o100644;
    c.writeUInt32LE((mode << 16) >>> 0, 38);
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
  return Buffer.concat([...locals, cd, end]);
}

/**
 * An overlapping zip bomb (Fifield): one compressed run, many central-directory
 * entries all pointing at it.
 */
function overlapZip(copies: number): Buffer {
  const raw = Buffer.alloc(64 * 1024);
  const packed = deflateRawSync(raw);
  const first = Buffer.from('zeros-0.bin');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc32(raw), 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(first.length, 26);
  const central: Buffer[] = [];
  for (let i = 0; i < copies; i++) {
    const name = Buffer.from(`zeros-${i}.bin`);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(0x0314, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc32(raw), 16);
    c.writeUInt32LE(packed.length, 20);
    c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    c.writeUInt32LE(0, 42); // every entry: the same local header and data
    central.push(c, name);
  }
  const offset = 30 + first.length + packed.length;
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(copies, 8);
  end.writeUInt16LE(copies, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([local, first, packed, cd, end]);
}

let h: Harness;
let extractor: ArchiveExtractor;
let me: { id: string; token: string; space: string };
const log = createLogger({ service: 'extract-test', level: 'silent' });

const put = async (token: string, space: string, name: string, data: Buffer, parentId?: string) => {
  const qs = new URLSearchParams({ spaceId: space, name, ...(parentId && { parentId }) });
  const res = await h.app.inject({
    method: 'PUT',
    url: `/api/v1/files/content?${qs.toString()}`,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/zip',
      'x-forwarded-for': randomIp(),
    },
    payload: data,
  });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json<{ node: { id: string } }>().node.id;
};
const list = async (parentId?: string) =>
  (
    await call(h, 'GET', `/files?spaceId=${me.space}${parentId ? `&parentId=${parentId}` : ''}`, {
      token: me.token,
    })
  ).json<{ id: string; name: string; kind: string; size: number | null }[]>();

/** Uploads a zip, asks for it to be extracted, and runs the job like the worker would. */
async function extract(name: string, zip: Buffer, parentId?: string, using = extractor) {
  const id = await put(me.token, me.space, name, zip, parentId);
  const res = await call(h, 'POST', `/files/${id}/extract`, { token: me.token });
  expect(res.statusCode, res.body).toBe(201);
  const job = res.json<{ id: string }>();
  await using.run(job.id, log);
  return (await call(h, 'GET', `/files/extract-jobs/${job.id}`, { token: me.token })).json<{
    status: string;
    error: string | null;
    targetId: string | null;
    totalEntries: number;
    doneEntries: number;
    skipped: number;
    totalBytes: number;
  }>();
}

beforeAll(async () => {
  h = await createHarness();
  extractor = new ArchiveExtractor(h.db.db, h.files);
  const adminToken = (await createAdmin(h)).token;
  const { email, id } = await createUser(h, adminToken, 'Zed');
  const token = (await login(h, email)).token;
  const spaces = (await call(h, 'GET', '/spaces', { token })).json<
    { id: string; kind: string }[]
  >();
  me = { id, token, space: spaces.find((s) => s.kind === 'personal')!.id };
});
afterAll(() => h.close());

describe('extracting', () => {
  it('unpacks folders and files into a folder named after the archive, leaving clutter out', async () => {
    const binary = Buffer.from(Array.from({ length: 3000 }, (_, i) => i % 251));
    const job = await extract(
      'Holiday.zip',
      makeZip([
        { name: 'Trip/' },
        { name: 'Trip/notes.txt', data: 'Day one: beach.' },
        { name: 'Trip/photos/sunset.bin', data: binary },
        { name: 'Trip/.DS_Store', data: 'junk' },
        { name: '__MACOSX/Trip/._notes.txt', data: 'junk' },
        { name: 'Trip/link', data: 'notes.txt', symlink: true },
        { name: 'readme.md', data: '# Hello' },
      ]),
    );
    expect(job).toMatchObject({
      status: 'done',
      error: null,
      totalEntries: 7,
      doneEntries: 7,
      skipped: 3,
    });

    const root = await list();
    const holiday = root.find((n) => n.name === 'Holiday' && n.kind === 'folder')!;
    expect(holiday.id).toBe(job.targetId);
    expect((await list(holiday.id)).map((n) => n.name).sort()).toEqual(
      ['readme.md', 'Trip'].sort(),
    );
    const trip = (await list(holiday.id)).find((n) => n.name === 'Trip')!;
    expect((await list(trip.id)).map((n) => n.name).sort()).toEqual(['notes.txt', 'photos']);
    const photos = (await list(trip.id)).find((n) => n.name === 'photos')!;
    const sunset = (await list(photos.id))[0]!;
    const content = await h.app.inject({
      method: 'GET',
      url: `/api/v1/files/${sunset.id}/content`,
      headers: { authorization: `Bearer ${me.token}` },
    });
    expect(content.rawPayload.equals(binary)).toBe(true);

    // Extracting again doesn't touch the first copy.
    const again = await extract('Holiday.zip', makeZip([{ name: 'a.txt', data: 'a' }]));
    expect(again.status).toBe('done');
    expect(
      (await list())
        .filter((n) => n.kind === 'folder' && n.name.startsWith('Holiday'))
        .map((n) => n.name)
        .sort(),
    ).toEqual(['Holiday', 'Holiday (2)']);
  });
});

describe('refusing what it shouldn’t extract', () => {
  it('refuses paths that escape the folder, and writes nothing', async () => {
    const before = (await list()).length;
    const job = await extract(
      'evil.zip',
      makeZip([
        { name: 'ok.txt', data: 'fine' },
        { name: '../escape.txt', data: 'gotcha' },
      ]),
    );
    expect(job.status).toBe('failed');
    expect(job.error).toMatch(/unsafe paths/);
    // Only the archive itself was added; nothing landed beside it.
    const after = await list();
    expect(after.length).toBe(before + 1);
    expect(after.some((n) => n.name === 'escape.txt')).toBe(false);
  });

  it('explains password-protected archives, zip bombs, full storage and non-zips', async () => {
    const locked = await extract(
      'locked.zip',
      makeZip([{ name: 'secret.txt', data: 'x', encrypted: true }]),
    );
    expect(locked).toMatchObject({ status: 'failed' });
    expect(locked.error).toMatch(/password-protected/);

    const bomb = await extract(
      'bomb.zip',
      makeZip([{ name: 'zeros.bin', data: 'tiny', claimSize: 2 ** 31 }]),
    );
    expect(bomb.error).toMatch(/zip bomb/);

    const notZip = await extract('fake.zip', Buffer.from('this is just text, not an archive'));
    expect(notZip.error).toMatch(/isn’t a valid zip/);

    // Room for the archive (it compresses well), not for what's inside it.
    const big = makeZip([{ name: 'a.txt', data: 'x'.repeat(200_000) }]);
    const usage = (await call(h, 'GET', `/spaces/${me.space}/usage`, { token: me.token })).json<{
      used: number;
    }>();
    await withSystem(h.db.db, (tx) =>
      tx
        .update(schema.spaces)
        .set({ quotaBytes: usage.used + big.length + 10_000 })
        .where(eq(schema.spaces.id, me.space)),
    );
    const full = await extract('big.zip', big);
    expect(full.status).toBe('failed');
    expect(full.error).toMatch(/Not enough space/);
    await withSystem(h.db.db, (tx) =>
      tx.update(schema.spaces).set({ quotaBytes: null }).where(eq(schema.spaces.id, me.space)),
    );
  });

  it('refuses zip bombs whatever the quota: overlapping entries, total size, ratio, entry count', async () => {
    const before = (await list()).length;
    // Many entries sharing one compressed run (each small, so no single entry looks wrong).
    const overlap = await extract('overlap.zip', overlapZip(50));
    expect(overlap.status).toBe('failed');
    expect(overlap.error).toMatch(/zip bomb/);

    // Total size, with no quota set (unlimited).
    const capped = new ArchiveExtractor(h.db.db, h.files, { maxTotalBytes: 10_000 });
    const tooBig = await extract(
      'toobig.zip',
      makeZip([
        { name: 'a.bin', data: Buffer.alloc(6_000, 1) },
        { name: 'b.bin', data: Buffer.alloc(6_000, 2) },
      ]),
      undefined,
      capped,
    );
    expect(tooBig.status).toBe('failed');
    expect(tooBig.error).toMatch(/the most that can be extracted/);

    // The whole archive's expansion, though no single entry passes the per-entry check.
    const ratio = new ArchiveExtractor(h.db.db, h.files, {
      ratioFloorBytes: 1_000,
      maxTotalRatio: 10,
    });
    const squashed = await extract(
      'squashed.zip',
      makeZip(
        Array.from({ length: 5 }, (_, i) => ({ name: `x${i}.txt`, data: 'x'.repeat(5_000) })),
      ),
      undefined,
      ratio,
    );
    expect(squashed.status).toBe('failed');
    expect(squashed.error).toMatch(/zip bomb/);

    const few = new ArchiveExtractor(h.db.db, h.files, { maxEntries: 2 });
    const many = await extract(
      'many.zip',
      makeZip([
        { name: 'a.txt', data: 'a' },
        { name: 'b.txt', data: 'b' },
        { name: 'c.txt', data: 'c' },
      ]),
      undefined,
      few,
    );
    expect(many.error).toMatch(/more than 2 items/);

    // Nothing but the archives themselves was added.
    expect((await list()).length).toBe(before + 4);
  });

  it('needs permission to add files beside the archive', async () => {
    const adminToken = (await createAdmin(h)).token;
    const { email, id } = await createUser(h, adminToken, 'Viewer');
    const viewer = (await login(h, email)).token;
    const folder = (
      await call(h, 'POST', '/files/folders', {
        token: me.token,
        body: { spaceId: me.space, name: 'Shared zips' },
      })
    ).json<{ id: string }>().id;
    const zipId = await put(
      me.token,
      me.space,
      'shared.zip',
      makeZip([{ name: 'a.txt', data: 'a' }]),
      folder,
    );
    await call(h, 'POST', `/access/files.node/${folder}`, {
      token: me.token,
      body: { principalType: 'user', principalId: id, role: 'viewer' },
    });
    expect((await call(h, 'POST', `/files/${zipId}/extract`, { token: viewer })).statusCode).toBe(
      403,
    );
  });

  it('can be cancelled', async () => {
    const zipId = await put(
      me.token,
      me.space,
      'later.zip',
      makeZip([{ name: 'a.txt', data: 'a' }]),
    );
    const job = (await call(h, 'POST', `/files/${zipId}/extract`, { token: me.token })).json<{
      id: string;
    }>();
    // A second request while one is waiting is refused.
    expect((await call(h, 'POST', `/files/${zipId}/extract`, { token: me.token })).statusCode).toBe(
      409,
    );
    expect(
      (await call(h, 'POST', `/files/extract-jobs/${job.id}/cancel`, { token: me.token }))
        .statusCode,
    ).toBe(204);
    await extractor.run(job.id, log);
    expect(
      (await call(h, 'GET', `/files/extract-jobs/${job.id}`, { token: me.token })).json(),
    ).toMatchObject({
      status: 'cancelled',
    });
    expect((await list()).some((n) => n.name === 'later' && n.kind === 'folder')).toBe(false);
    // Recent jobs are listed for the progress tray.
    const recent = (await call(h, 'GET', '/files/extract-jobs', { token: me.token })).json<
      { id: string }[]
    >();
    expect(recent.map((r) => r.id)).toContain(job.id);
  });
});
