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

/** A photo as ingestion would register it, with real bytes in the built-in pool. */
async function photo(spaceId: string, name: string, takenAt: string) {
  const bytes = Buffer.from(`${name}:${randomUUID()}`.repeat(20));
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

beforeAll(async () => {
  h = await createHarness();
  const admin = (await createAdmin(h)).token;
  alice = await person(admin, 'alice');
  bob = await person(admin, 'bob');
});
afterAll(() => h.close());

describe('media over HTTP', () => {
  it('makes playback links (AirPlay) that work without signing in, for that item only', async () => {
    const carol = await person((await createAdmin(h)).token, 'carol');
    const clip = await photo(carol.space, 'clip.mov', '2024-06-01T10:00:00Z');
    const res = await call(h, 'GET', `/media/assets/${clip.id}/playback-link`, {
      token: carol.token,
    });
    expect(res.statusCode, res.body).toBe(200);
    const { url } = res.json<{ url: string }>();
    expect(url).toMatch(/\/api\/v1\/play\/[^/]+\/clip\.mp4$/);
    const path = new URL(url).pathname;
    // No sign-in header, with a range, as an Apple TV asks.
    const played = await h.app.inject({
      method: 'GET',
      url: path,
      headers: { range: 'bytes=0-9' },
    });
    expect(played.statusCode).toBe(206);
    expect(played.rawPayload).toEqual(clip.bytes.subarray(0, 10));
    // Files too, with a real type even when uploaded as plain bytes.
    const put = await h.app.inject({
      method: 'PUT',
      url: `/api/v1/files/content?spaceId=${carol.space}&name=movie.mp4`,
      headers: {
        authorization: `Bearer ${carol.token}`,
        'content-type': 'application/octet-stream',
      },
      payload: 'not really a movie',
    });
    const fileId = put.json<{ node: { id: string } }>().node.id;
    const fileLink = (
      await call(h, 'GET', `/files/${fileId}/playback-link`, { token: carol.token })
    ).json<{ url: string }>().url;
    const file = await h.app.inject({ method: 'GET', url: new URL(fileLink).pathname });
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toBe('video/mp4');
    expect(file.body).toBe('not really a movie');
    // A tampered link, and someone who can't see the item, get nothing.
    const tampered = path.replace(/\.([A-Za-z0-9_-]{4})/, '.AAAA');
    expect((await h.app.inject({ method: 'GET', url: tampered })).statusCode).toBe(404);
    expect(
      (await call(h, 'GET', `/media/assets/${clip.id}/playback-link`, { token: bob.token }))
        .statusCode,
    ).toBe(404);
  });

  it('pages the timeline and serves originals with ranges, privately', async () => {
    const older = await photo(alice.space, 'older.jpg', '2023-05-01T10:00:00Z');
    const newer = await photo(alice.space, 'newer.jpg', '2024-05-01T10:00:00Z');
    const page = (
      await call(h, 'GET', `/media/timeline?spaceId=${alice.space}&limit=1`, { token: alice.token })
    ).json<{ items: { id: string; originalName: string }[]; nextCursor: string }>();
    expect(page.items.map((i) => i.originalName)).toEqual(['newer.jpg']);
    const next = (
      await call(h, 'GET', `/media/timeline?spaceId=${alice.space}&cursor=${page.nextCursor}`, {
        token: alice.token,
      })
    ).json<{ items: { id: string }[] }>();
    expect(next.items.map((i) => i.id)).toEqual([older.id]);
    // Oldest first, paged the same way.
    const oldest = (
      await call(h, 'GET', `/media/timeline?spaceId=${alice.space}&limit=1&order=oldest`, {
        token: alice.token,
      })
    ).json<{ items: { id: string }[]; nextCursor: string }>();
    expect(oldest.items.map((i) => i.id)).toEqual([older.id]);
    const then = (
      await call(
        h,
        'GET',
        `/media/timeline?spaceId=${alice.space}&order=oldest&cursor=${oldest.nextCursor}`,
        { token: alice.token },
      )
    ).json<{ items: { id: string }[] }>();
    expect(then.items.map((i) => i.id)).toEqual([newer.id]);

    const res = await h.app.inject({
      method: 'GET',
      url: `/api/v1/media/assets/${newer.id}/original?inline=true`,
      headers: { authorization: `Bearer ${alice.token}`, range: 'bytes=0-9' },
    });
    expect(res.statusCode).toBe(206);
    expect(res.rawPayload).toEqual(newer.bytes.subarray(0, 10));
    expect(res.headers['content-disposition']).toMatch(/^inline/);
    expect(res.headers['content-security-policy']).toMatch(/^sandbox/);

    expect(
      (await call(h, 'GET', `/media/assets/${newer.id}`, { token: bob.token })).statusCode,
    ).toBe(404);
    expect(
      (await call(h, 'GET', `/media/assets/${newer.id}/original`, { token: bob.token })).statusCode,
    ).toBe(404);
  });

  it('runs an album end to end: create, add, favorite, tag, share, trash', async () => {
    const a = await photo(alice.space, 'a.jpg', '2024-01-01T00:00:00Z');
    const b = await photo(alice.space, 'b.jpg', '2024-01-02T00:00:00Z');
    const { id } = (
      await call(h, 'POST', '/media/albums', {
        token: alice.token,
        body: { spaceId: alice.space, title: 'Weekend', assetIds: [a.id] },
      })
    ).json<{ id: string }>();
    await call(h, 'POST', `/media/albums/${id}/items`, {
      token: alice.token,
      body: { ids: [b.id] },
    });
    await call(h, 'PUT', `/media/assets/${b.id}/favorite`, { token: alice.token });
    await call(h, 'PUT', `/media/assets/${b.id}/tags`, {
      token: alice.token,
      body: { names: ['Beach'] },
    });
    await call(h, 'PATCH', `/media/assets/${b.id}`, {
      token: alice.token,
      body: { rating: 4, title: 'Best one' },
    });

    const album = (await call(h, 'GET', `/media/albums/${id}`, { token: alice.token })).json<{
      items: { id: string; favorite: boolean }[];
    }>();
    expect(album.items.map((i) => i.id)).toEqual([a.id, b.id]);
    expect(album.items[1]!.favorite).toBe(true);
    const detail = (await call(h, 'GET', `/media/assets/${b.id}`, { token: alice.token })).json<{
      tags: { name: string }[];
      albums: { title: string }[];
      rating: number;
      title: string;
    }>();
    expect(detail).toMatchObject({
      rating: 4,
      title: 'Best one',
      tags: [{ name: 'Beach' }],
      albums: [{ title: 'Weekend' }],
    });

    // Shared with Bob through the existing access API: he sees the album, not the rest.
    const bobId = (await call(h, 'GET', '/auth/session', { token: bob.token })).json<{
      user: { id: string };
    }>().user.id;
    expect(
      (
        await call(h, 'POST', `/access/media.album/${id}`, {
          token: alice.token,
          body: { principalType: 'user', principalId: bobId, role: 'viewer' },
        })
      ).statusCode,
    ).toBeLessThan(300);
    expect(
      (await call(h, 'GET', `/media/albums/${id}`, { token: bob.token })).json<{
        items: unknown[];
      }>().items,
    ).toHaveLength(2);
    expect(
      (await call(h, 'GET', '/media/timeline', { token: bob.token })).json<{ items: unknown[] }>()
        .items,
    ).toEqual([]);

    // Trashing removes it from the album view; restoring brings it back.
    await call(h, 'POST', '/media/assets/trash', { token: alice.token, body: { ids: [a.id] } });
    expect(
      (await call(h, 'GET', `/media/albums/${id}`, { token: alice.token })).json<{
        items: unknown[];
      }>().items,
    ).toHaveLength(1);
    await call(h, 'POST', '/media/assets/restore', { token: alice.token, body: { ids: [a.id] } });
    expect(
      (await call(h, 'GET', `/media/albums/${id}`, { token: alice.token })).json<{
        items: unknown[];
      }>().items,
    ).toHaveLength(2);
  });

  it('serves renditions with immutable caching when the URL carries the hash', async () => {
    const p = await photo(alice.space, 'rendered.jpg', '2024-02-02T00:00:00Z');
    const webp = Buffer.from('RIFF....WEBPVP8 fake thumbnail bytes');
    const sha256 = createHash('sha256').update(webp).digest('hex');
    const key = newBlobKey();
    await h.files.pools.builtin.put(key, Readable.from([webp]));
    await withSystem(h.db.db, async (tx) => {
      await tx.insert(schema.blobs).values({ key, sizeBytes: webp.length, sha256 });
      await tx.insert(schema.derivatives).values({
        assetId: p.id,
        kind: 'thumb',
        recipe: 1,
        storagePool: 'default',
        blobKey: key,
        mimeType: 'image/webp',
        width: 10,
        height: 10,
        sizeBytes: webp.length,
        sha256,
      });
    });
    const page = (
      await call(h, 'GET', `/media/timeline?spaceId=${alice.space}`, { token: alice.token })
    ).json<{
      items: { id: string; renditions: { thumb?: string } }[];
    }>();
    const v = page.items.find((i) => i.id === p.id)!.renditions.thumb!;
    expect(sha256.startsWith(v)).toBe(true);

    const res = await h.app.inject({
      method: 'GET',
      url: `/api/v1/media/assets/${p.id}/rendition/thumb?v=${v}`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload).toEqual(webp);
    expect(res.headers['content-type']).toBe('image/webp');
    expect(res.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    // Missing renditions and other people's photos are both just "not found".
    expect(
      (await call(h, 'GET', `/media/assets/${p.id}/rendition/preview`, { token: alice.token }))
        .statusCode,
    ).toBe(404);
    expect(
      (await call(h, 'GET', `/media/assets/${p.id}/rendition/thumb`, { token: bob.token }))
        .statusCode,
    ).toBe(404);
  });

  it('takes uploads straight into Photos, recognising the same picture again', async () => {
    const put = (
      token: string,
      space: string,
      name: string,
      payload: string,
      type = 'image/jpeg',
    ) =>
      h.app.inject({
        method: 'PUT',
        url: `/api/v1/media/upload?spaceId=${space}&name=${encodeURIComponent(name)}&modified=${Date.UTC(2018, 0, 2)}`,
        headers: { authorization: `Bearer ${token}`, 'content-type': type },
        payload,
      });
    const bytes = `jpeg-ish ${randomUUID()}`;
    const first = await put(alice.token, alice.space, 'direct.jpg', bytes);
    expect(first.statusCode).toBe(201);
    const { assetId, status } = first.json<{ assetId: string; status: string }>();
    expect(status).toBe('added');
    expect((await put(alice.token, alice.space, 'again.jpg', bytes)).json()).toEqual({
      status: 'duplicate',
      assetId,
    });
    const detail = (await call(h, 'GET', `/media/assets/${assetId}`, { token: alice.token })).json<{
      sortAt: string;
      source: unknown;
    }>();
    expect(detail).toMatchObject({ sortAt: '2018-01-02T00:00:00.000Z', source: null });
    expect(
      (await put(alice.token, alice.space, 'doc.pdf', 'pdf', 'application/pdf')).statusCode,
    ).toBe(400);
    expect((await put(bob.token, alice.space, 'sneaky.jpg', 'x')).statusCode).toBe(404);
  });

  it('takes big photos and videos in resumable chunks, straight into Photos', async () => {
    const chunked = async (bytes: Buffer, name: string) => {
      const created = await call(h, 'POST', '/uploads', {
        token: alice.token,
        body: {
          target: 'media',
          spaceId: alice.space,
          name,
          size: bytes.length,
          contentType: 'video/mp4',
          fileModifiedAt: Date.UTC(2017, 6, 1),
        },
      });
      expect(created.statusCode).toBe(201);
      const s = created.json<{ id: string; chunkSize: number; partCount: number }>();
      for (let n = 1; n <= s.partCount; n++) {
        const part = bytes.subarray((n - 1) * s.chunkSize, n * s.chunkSize);
        const res = await h.app.inject({
          method: 'PUT',
          url: `/api/v1/uploads/${s.id}/parts/${n}`,
          headers: {
            authorization: `Bearer ${alice.token}`,
            'content-type': 'application/octet-stream',
          },
          payload: part,
        });
        expect(res.statusCode).toBeLessThan(300);
      }
      return call(h, 'POST', `/uploads/${s.id}/complete`, { token: alice.token });
    };
    const big = Buffer.concat([Buffer.from(randomUUID()), Buffer.alloc(700 * 1024, 7)]);
    const first = await chunked(big, 'holiday.mp4');
    expect(first.statusCode).toBe(200);
    const { assetId, status } = first.json<{ assetId: string; status: string }>();
    expect(status).toBe('added');
    const detail = (await call(h, 'GET', `/media/assets/${assetId}`, { token: alice.token })).json<{
      kind: string;
      sizeBytes: number;
      sortAt: string;
    }>();
    expect(detail).toMatchObject({
      kind: 'video',
      sizeBytes: big.length,
      sortAt: '2017-07-01T00:00:00.000Z',
    });
    expect((await chunked(big, 'holiday again.mp4')).json()).toEqual({
      assetId,
      status: 'duplicate',
    });
    // Photos uploads never touch Files.
    expect(
      (await call(h, 'GET', `/files?spaceId=${alice.space}`, { token: alice.token }))
        .json<{ name: string }[]>()
        .map((n) => n.name),
    ).not.toContain('holiday.mp4');
  });
});
