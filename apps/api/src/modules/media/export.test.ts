import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { schema, withSystem } from '@keepbox/db';
import { newBlobKey } from '@keepbox/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  type Harness,
} from '../../../test/harness.ts';
import { readZip } from '../../../test/zip.ts';

let h: Harness;
let alice: { token: string; space: string };
let bob: { token: string; space: string };

async function person(admin: string, name: string) {
  const { email } = await createUser(h, admin, name);
  const token = (await login(h, email)).token;
  const spaces = (await call(h, 'GET', '/spaces', { token })).json<
    { id: string; kind: string }[]
  >();
  return { token, space: spaces.find((s) => s.kind === 'personal')!.id };
}

async function photo(spaceId: string, name: string, takenAt: string) {
  const bytes = Buffer.from(`${name}:${randomUUID()}`.repeat(10));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const key = newBlobKey();
  await h.files.pools.builtin.put(key, Readable.from([bytes]));
  const [a] = await withSystem(h.db.db, async (tx) => {
    await tx.insert(schema.blobs).values({ key, sizeBytes: bytes.length, sha256 });
    return tx
      .insert(schema.assets)
      .values({
        spaceId,
        kind: 'photo',
        blobKey: key,
        sizeBytes: bytes.length,
        sha256,
        mimeType: 'image/jpeg',
        originalName: name,
        takenAt: new Date(takenAt),
      })
      .returning();
  });
  return { id: a!.id, bytes };
}

const download = async (method: 'GET' | 'POST', url: string, token: string, form?: string) => {
  const res = await h.app.inject({
    method,
    url: `/api/v1${url}`,
    headers: {
      authorization: `Bearer ${token}`,
      ...(form && { 'content-type': 'application/x-www-form-urlencoded' }),
    },
    ...(form && { payload: form }),
  });
  return res;
};

beforeAll(async () => {
  h = await createHarness();
  const admin = (await createAdmin(h)).token;
  alice = await person(admin, 'alice');
  bob = await person(admin, 'bob');
});
afterAll(() => h.close());

describe('export', () => {
  it('downloads an album with XMP sidecars holding titles, ratings and tags', async () => {
    const a = await photo(alice.space, 'IMG_0001.jpg', '2024-06-01T10:00:00Z');
    const b = await photo(alice.space, 'IMG_0002.jpg', '2024-06-02T10:00:00Z');
    await call(h, 'PATCH', `/media/assets/${a.id}`, {
      token: alice.token,
      body: { title: 'Dunes & dawn', rating: 5 },
    });
    await call(h, 'PUT', `/media/assets/${a.id}/tags`, {
      token: alice.token,
      body: { names: ['desert', 'sunrise'] },
    });
    const album = (
      await call(h, 'POST', '/media/albums', {
        token: alice.token,
        body: { spaceId: alice.space, title: 'Road trip', assetIds: [a.id, b.id] },
      })
    ).json<{ id: string }>();

    const res = await download('GET', `/media/albums/${album.id}/archive`, alice.token);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toContain('Road trip.zip');
    const files = readZip(res.rawPayload);
    expect([...files.keys()].sort()).toEqual(['IMG_0001.jpg', 'IMG_0001.xmp', 'IMG_0002.jpg']);
    expect(files.get('IMG_0001.jpg')!.equals(a.bytes)).toBe(true);
    const xmp = files.get('IMG_0001.xmp')!.toString();
    expect(xmp).toContain('Dunes &amp; dawn');
    expect(xmp).toContain('xmp:Rating="5"');
    expect(xmp).toContain('<rdf:li>sunrise</rdf:li>');

    const plain = readZip(
      (await download('GET', `/media/albums/${album.id}/archive?sidecars=false`, alice.token))
        .rawPayload,
    );
    expect([...plain.keys()].sort()).toEqual(['IMG_0001.jpg', 'IMG_0002.jpg']);
  });

  it('downloads a selection by form POST, keeping same-named files apart', async () => {
    const a = await photo(alice.space, 'DSC_9.jpg', '2023-01-01T10:00:00Z');
    const b = await photo(alice.space, 'DSC_9.jpg', '2023-02-01T10:00:00Z');
    await call(h, 'PATCH', `/media/assets/${b.id}`, { token: alice.token, body: { rating: 2 } });
    const res = await download('POST', '/media/export', alice.token, `ids=${a.id},${b.id}`);
    expect(res.statusCode).toBe(200);
    const files = readZip(res.rawPayload);
    expect([...files.keys()].sort()).toEqual(['DSC_9 (2).jpg', 'DSC_9 (2).xmp', 'DSC_9.jpg']);
    // Someone else's photo can't be slipped into a download.
    const theirs = await photo(bob.space, 'private.jpg', '2023-03-01T10:00:00Z');
    expect(
      (await download('POST', '/media/export', alice.token, `ids=${a.id},${theirs.id}`)).statusCode,
    ).toBe(404);
  });

  it('exports a whole library by year and month, with albums.json', async () => {
    const me = alice;
    const old = await photo(me.space, 'old.jpg', '2019-12-31T10:00:00Z');
    const res = await download('GET', `/media/libraries/${me.space}/export`, me.token);
    expect(res.statusCode).toBe(200);
    const files = readZip(res.rawPayload);
    expect(files.has('2019/2019-12/old.jpg')).toBe(true);
    expect(files.get('2019/2019-12/old.jpg')!.equals(old.bytes)).toBe(true);
    const manifest = JSON.parse(files.get('albums.json')!.toString()) as {
      albums: { title: string; items: string[] }[];
    };
    const trip = manifest.albums.find((x) => x.title === 'Road trip')!;
    expect(trip.items).toEqual(['2024/2024-06/IMG_0001.jpg', '2024/2024-06/IMG_0002.jpg']);
    // Only your own libraries.
    expect(
      (await download('GET', `/media/libraries/${me.space}/export`, bob.token)).statusCode,
    ).toBe(404);
  });
});
