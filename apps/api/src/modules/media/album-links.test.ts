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
  randomIp,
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

async function photo(spaceId: string, name: string) {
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
        takenAt: new Date('2025-06-01T10:00:00Z'),
      })
      .returning();
  });
  return { id: a!.id, bytes };
}

/** An anonymous visitor with a cookie jar. */
function visitor() {
  const jar: Record<string, string> = {};
  const ip = randomIp();
  return async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const res = await h.app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { 'x-forwarded-for': ip, origin: 'http://cloud.test' },
      cookies: jar,
      ...(payload !== undefined && { payload: payload as string }),
    });
    for (const c of res.cookies) jar[c.name] = c.value;
    return res;
  };
}

beforeAll(async () => {
  h = await createHarness();
  const admin = (await createAdmin(h)).token;
  alice = await person(admin, 'alice');
  bob = await person(admin, 'bob');
});
afterAll(() => h.close());

async function album() {
  const beach = await photo(alice.space, 'beach.jpg');
  const dunes = await photo(alice.space, 'dunes.jpg');
  const secret = await photo(alice.space, 'secret.jpg');
  const created = await call(h, 'POST', '/media/albums', {
    token: alice.token,
    body: { spaceId: alice.space, title: 'Summer 2025', assetIds: [beach.id, dunes.id] },
  });
  expect(created.statusCode).toBe(201);
  return { id: created.json<{ id: string }>().id, beach, dunes, secret };
}

describe('album sharing', () => {
  it('is private by default, and shared albums show only their own items', async () => {
    const a = await album();
    // Nobody but the library can see it, and it has no links.
    expect((await call(h, 'GET', `/media/albums/${a.id}`, { token: bob.token })).statusCode).toBe(
      404,
    );
    const access = (
      await call(h, 'GET', `/access/media.album/${a.id}`, { token: alice.token })
    ).json<{ principalType: string; source: string }[]>();
    expect(access.every((x) => x.source === 'space')).toBe(true);
    expect(
      (await call(h, 'GET', `/sharing/links?albumId=${a.id}`, { token: alice.token })).json(),
    ).toEqual([]);

    // Shared with Bob: he sees the album and its two photos, never the rest of the library.
    const bobId = (await call(h, 'GET', '/auth/session', { token: bob.token })).json<{
      user: { id: string };
    }>().user.id;
    const shared = await call(h, 'POST', `/access/media.album/${a.id}`, {
      token: alice.token,
      body: { principalType: 'user', principalId: bobId, role: 'viewer' },
    });
    expect(shared.statusCode).toBeLessThan(300);
    const seen = (await call(h, 'GET', `/media/albums/${a.id}`, { token: bob.token })).json<{
      items: { id: string }[];
    }>();
    expect(seen.items.map((i) => i.id).sort()).toEqual([a.beach.id, a.dunes.id].sort());
    expect(
      (await call(h, 'GET', `/media/assets/${a.secret.id}/original`, { token: bob.token }))
        .statusCode,
    ).toBe(404);
    expect(
      (await call(h, 'GET', `/media/assets/${a.beach.id}/original`, { token: bob.token })).body,
    ).toBe(a.beach.bytes.toString());
  });

  it('public album links: password, gallery, originals, zip, nothing else, and turning off', async () => {
    const a = await album();
    expect(
      (
        await call(h, 'POST', '/sharing/links', {
          token: alice.token,
          body: { albumId: a.id, scope: 'edit' },
        })
      ).statusCode,
    ).toBe(400);
    const created = await call(h, 'POST', '/sharing/links', {
      token: alice.token,
      body: { albumId: a.id, scope: 'view', password: 'sandcastle' },
    });
    expect(created.statusCode).toBe(201);
    const { url, link } = created.json<{
      url: string;
      link: { id: string; resourceType: string };
    }>();
    expect(link.resourceType).toBe('media.album');
    const token = url.split('/s/')[1]!;
    const v = visitor();

    const info = (await v('GET', `/public/links/${token}`)).json<{
      kind: string;
      name: string;
      requiresPassword: boolean;
    }>();
    expect(info).toMatchObject({ kind: 'album', name: 'Summer 2025', requiresPassword: true });
    expect((await v('GET', `/public/links/${token}/album`)).statusCode).toBe(401);
    expect((await v('POST', `/public/links/${token}/open`, { password: 'nope' })).statusCode).toBe(
      401,
    );
    expect(
      (await v('POST', `/public/links/${token}/open`, { password: 'sandcastle' })).statusCode,
    ).toBe(200);

    const gallery = (await v('GET', `/public/links/${token}/album`)).json<{
      title: string;
      items: { id: string; name: string }[];
    }>();
    expect(gallery.title).toBe('Summer 2025');
    expect(gallery.items.map((i) => i.name).sort()).toEqual(['beach.jpg', 'dunes.jpg']);
    expect(JSON.stringify(gallery)).not.toContain(alice.space);

    const original = await v('GET', `/public/links/${token}/album/${a.beach.id}/original`);
    expect(original.statusCode).toBe(200);
    expect(original.body).toBe(a.beach.bytes.toString());
    // Other photos of the library are out of reach, even by id.
    expect(
      (await v('GET', `/public/links/${token}/album/${a.secret.id}/original`)).statusCode,
    ).toBe(404);

    const zip = await v('GET', `/public/links/${token}/album/archive`);
    expect(zip.statusCode).toBe(200);
    expect(zip.headers['content-type']).toBe('application/zip');
    expect(zip.rawPayload.includes(Buffer.from('beach.jpg'))).toBe(true);
    expect(zip.rawPayload.includes(Buffer.from('secret.jpg'))).toBe(false);

    // A photo moved to the trash disappears from the link.
    await call(h, 'POST', '/media/assets/trash', {
      token: alice.token,
      body: { ids: [a.dunes.id] },
    });
    const after = (await v('GET', `/public/links/${token}/album`)).json<{ items: unknown[] }>();
    expect(after.items).toHaveLength(1);
    expect((await v('GET', `/public/links/${token}/album/${a.dunes.id}/original`)).statusCode).toBe(
      404,
    );

    // Album links can't be used as file links, and turning it off ends access at once.
    expect((await v('GET', `/public/links/${token}/items`)).json()).toEqual([]);
    expect(
      (await call(h, 'DELETE', `/sharing/links/${link.id}`, { token: alice.token })).statusCode,
    ).toBe(204);
    expect((await v('GET', `/public/links/${token}/album`)).statusCode).toBe(404);
  });
});
