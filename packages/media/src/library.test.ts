import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { AuthzError, createTeamSpace, grantAccess, setSpaceMember } from '@keepbox/authz';
import { createDb, schema, withPrincipal, withSystem, type DbHandle } from '@keepbox/db';
import { StoragePools } from '@keepbox/files';
import { LocalBlobStore, newBlobKey } from '@keepbox/storage';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { MediaLibrary } from './index.ts';

let h: DbHandle;
let root: string;
let blobs: LocalBlobStore;
let lib: MediaLibrary;

interface Person {
  id: string;
  space: string;
}
let alice: Person;
let bob: Person;

async function person(name: string): Promise<Person> {
  return withSystem(h.db, async (tx) => {
    const [u] = await tx
      .insert(schema.users)
      .values({ email: `${name}+${randomUUID().slice(0, 8)}@example.test`, displayName: name })
      .returning();
    const [s] = await tx
      .insert(schema.spaces)
      .values({ kind: 'personal', name, ownerUserId: u!.id })
      .returning();
    await tx
      .insert(schema.spaceMembers)
      .values({ spaceId: s!.id, principalType: 'user', principalId: u!.id, role: 'owner' });
    return { id: u!.id, space: s!.id };
  });
}

/** An asset as ingestion would create it, with real bytes in storage. */
async function photo(
  spaceId: string,
  name: string,
  opts: { takenAt?: Date | null; kind?: 'photo' | 'video'; withFile?: boolean } = {},
) {
  const bytes = Buffer.from(`${name} ${randomUUID()}`);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const key = newBlobKey();
  await blobs.put(key, Readable.from([bytes]));
  return withSystem(h.db, async (tx) => {
    await tx.insert(schema.blobs).values({ key, sizeBytes: bytes.length, sha256 });
    let sourceVersionId: string | null = null;
    let nodeId: string | null = null;
    if (opts.withFile) {
      const [node] = await tx
        .insert(schema.nodes)
        .values({ spaceId, kind: 'file', name })
        .returning();
      const [v] = await tx
        .insert(schema.versions)
        .values({
          nodeId: node!.id,
          blobKey: key,
          sizeBytes: bytes.length,
          sha256,
          mimeType: 'image/jpeg',
        })
        .returning();
      sourceVersionId = v!.id;
      nodeId = node!.id;
    }
    const [a] = await tx
      .insert(schema.assets)
      .values({
        spaceId,
        kind: opts.kind ?? 'photo',
        blobKey: key,
        sizeBytes: bytes.length,
        sha256,
        mimeType: opts.kind === 'video' ? 'video/mp4' : 'image/jpeg',
        originalName: name,
        takenAt: opts.takenAt === undefined ? new Date('2024-06-01T12:00:00Z') : opts.takenAt,
        sourceVersionId,
      })
      .returning();
    return { ...a!, nodeId, bytes };
  });
}

const kind = async (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof AuthzError ? e.kind : String(e)),
  );

beforeAll(async () => {
  h = createDb(inject('databaseUrl'));
  root = mkdtempSync(join(tmpdir(), 'cloud-media-'));
  blobs = new LocalBlobStore(root);
  lib = new MediaLibrary(h.db, new StoragePools(h.db, blobs));
  alice = await person('alice');
  bob = await person('bob');
});
afterAll(async () => {
  await h.close();
  rmSync(root, { recursive: true, force: true });
});

describe('timeline', () => {
  it('lists my library newest first, pages with a cursor, and never shows other people’s photos', async () => {
    const me = await person('timeline');
    const dates = ['2023-01-05', '2024-03-10', '2024-03-02', '2022-12-25'];
    for (const [i, d] of dates.entries())
      await photo(me.space, `p${i}.jpg`, { takenAt: new Date(`${d}T10:00:00Z`) });
    await photo(bob.space, 'bobs.jpg');

    const page1 = await lib.timeline(me.id, { limit: 2 });
    expect(page1.items.map((a) => a.originalName)).toEqual(['p1.jpg', 'p2.jpg']);
    const page2 = await lib.timeline(me.id, { limit: 2, cursor: page1.nextCursor! });
    expect(page2.items.map((a) => a.originalName)).toEqual(['p0.jpg', 'p3.jpg']);
    expect(page2.nextCursor).toBeNull();

    expect(await lib.months(me.id)).toEqual([
      { month: '2024-03', count: 2 },
      { month: '2023-01', count: 1 },
      { month: '2022-12', count: 1 },
    ]);
    // Bob's photo isn't anywhere in my timeline, and I can't open it directly.
    const bobs = (await lib.timeline(bob.id)).items[0]!;
    expect(await kind(lib.get(me.id, bobs.id))).toBe('not_found');
  });

  it('falls back to the upload time when the capture time is unknown', async () => {
    const me = await person('undated');
    await photo(me.space, 'old.jpg', { takenAt: new Date('2001-01-01T00:00:00Z') });
    await photo(me.space, 'undated.jpg', { takenAt: null });
    expect((await lib.timeline(me.id)).items.map((a) => a.originalName)).toEqual([
      'undated.jpg',
      'old.jpg',
    ]);
  });

  it('filters by kind, favorites, archive, tag and text', async () => {
    const me = await person('filters');
    const beach = await photo(me.space, 'beach.jpg');
    const clip = await photo(me.space, 'clip.mp4', { kind: 'video' });
    const hidden = await photo(me.space, 'receipt.jpg');
    await lib.setFavorite(me.id, beach.id, true);
    await lib.update(me.id, hidden.id, { archived: true });
    await lib.setTags(me.id, clip.id, ['Summer', 'Family']);
    await lib.update(me.id, beach.id, { description: 'Sunset at the pier' });

    const names = async (q: Parameters<MediaLibrary['timeline']>[1]) =>
      (await lib.timeline(me.id, q)).items.map((a) => a.originalName);
    expect(await names({})).toEqual(expect.arrayContaining(['beach.jpg', 'clip.mp4']));
    expect(await names({})).not.toContain('receipt.jpg');
    expect(await names({ archived: true })).toEqual(['receipt.jpg']);
    expect(await names({ kind: 'video' })).toEqual(['clip.mp4']);
    expect(await names({ favorites: true })).toEqual(['beach.jpg']);
    expect(await names({ q: 'pier' })).toEqual(['beach.jpg']);
    expect(await names({ q: 'summer' })).toEqual(['clip.mp4']);
    const [family] = (await lib.listTags(me.id, me.space)).filter((t) => t.name === 'Family');
    expect(family!.count).toBe(1);
    expect(await names({ tagId: family!.id })).toEqual(['clip.mp4']);
  });
});

describe('uploading straight into Photos', () => {
  const body = (s: string) => Readable.from([Buffer.from(s)]);

  it('adds photos to the library, recognises the same picture again, and refuses non-media', async () => {
    const me = await person('uploader');
    const first = await lib.importUpload(me.id, {
      spaceId: me.space,
      name: 'beach.jpg',
      contentType: 'image/jpeg',
      body: body('pixels-1'),
      fileModifiedAt: new Date('2019-05-04T10:00:00Z'),
    });
    expect(first.status).toBe('added');
    const again = await lib.importUpload(me.id, {
      spaceId: me.space,
      name: 'beach copy.jpg',
      body: body('pixels-1'),
    });
    expect(again).toEqual({ status: 'duplicate', assetId: first.assetId });
    const [only] = (await lib.timeline(me.id)).items;
    // No EXIF yet: sorted by the file's own modified time.
    expect(only).toMatchObject({
      originalName: 'beach.jpg',
      sortAt: new Date('2019-05-04T10:00:00Z'),
    });
    expect(
      await kind(
        lib.importUpload(me.id, {
          spaceId: me.space,
          name: 'notes.pdf',
          contentType: 'application/pdf',
          body: body('x'),
        }),
      ),
    ).toBe('invalid');
    // Nothing from Files is involved: no file node was created.
    const nodes = await withSystem(h.db, (tx) =>
      tx.select().from(schema.nodes).where(eq(schema.nodes.spaceId, me.space)),
    );
    expect(nodes).toEqual([]);
  });

  it('only lets editors upload, and counts uploads against the space’s quota', async () => {
    const me = await person('quota');
    await withSystem(h.db, (tx) =>
      tx.update(schema.spaces).set({ quotaBytes: 10 }).where(eq(schema.spaces.id, me.space)),
    );
    expect(
      await kind(
        lib.importUpload(me.id, {
          spaceId: me.space,
          name: 'big.jpg',
          body: body('more than ten bytes'),
        }),
      ),
    ).toMatch(/quota|storage|space/i);
    expect(
      await kind(lib.importUpload(bob.id, { spaceId: me.space, name: 'x.jpg', body: body('x') })),
    ).toBe('not_found');
  });

  it('attaches an XMP sidecar to the photo with the same name', async () => {
    const me = await person('raw');
    const raw = await lib.importUpload(me.id, {
      spaceId: me.space,
      name: 'DSC_0001.NEF',
      contentType: 'application/octet-stream',
      body: body('raw'),
    });
    expect(raw.status).toBe('added');
    expect(
      await lib.importUpload(me.id, {
        spaceId: me.space,
        name: 'DSC_0001.xmp',
        body: body('<x:xmpmeta/>'),
      }),
    ).toEqual({
      status: 'sidecar',
      assetId: raw.assetId,
    });
    const [a] = await withSystem(h.db, (tx) =>
      tx.select().from(schema.assets).where(eq(schema.assets.id, raw.assetId)),
    );
    expect(a!.sidecarBlobKey).not.toBeNull();
    expect(
      await kind(
        lib.importUpload(me.id, { spaceId: me.space, name: 'nobody.xmp', body: body('<x/>') }),
      ),
    ).toBe('invalid');
  });
});

describe('places', () => {
  it('lists where photos were taken, and filters by place', async () => {
    const me = await person('traveller');
    const at = async (name: string, city: string | null, country: string) => {
      const a = await photo(me.space, name);
      await withSystem(h.db, (tx) =>
        tx.update(schema.assets).set({ city, country }).where(eq(schema.assets.id, a.id)),
      );
    };
    await at('moab-1.jpg', 'Moab', 'United States');
    await at('moab-2.jpg', 'Moab', 'United States');
    await at('lisbon.jpg', 'Lisbon', 'Portugal');
    await at('somewhere.jpg', null, 'Portugal');
    const places = await lib.places(me.id);
    expect(places.map((p) => [p.city, p.country, p.count])).toEqual([
      ['Moab', 'United States', 2],
      ['Lisbon', 'Portugal', 1],
      [null, 'Portugal', 1],
    ]);
    const names = async (place: string) =>
      (await lib.timeline(me.id, { place })).items.map((a) => a.originalName).sort();
    expect(await names('Moab, United States')).toEqual(['moab-1.jpg', 'moab-2.jpg']);
    expect(await names('Portugal')).toEqual(['lisbon.jpg', 'somewhere.jpg']);
    expect((await lib.timeline(me.id, { q: 'lisbon' })).items.map((a) => a.originalName)).toEqual([
      'lisbon.jpg',
    ]);
  });
});

describe('assets', () => {
  it('keeps user-owned metadata, validates it, and lets only editors change it', async () => {
    const a = await photo(alice.space, 'portrait.jpg');
    await lib.update(alice.id, a.id, { title: '  Grandma  ', rating: 5 });
    const detail = await lib.get(alice.id, a.id);
    expect(detail.asset).toMatchObject({ title: 'Grandma', rating: 5 });
    expect(await kind(lib.update(alice.id, a.id, { rating: 6 }))).toBe('invalid');
    expect(await kind(lib.update(bob.id, a.id, { title: 'mine' }))).toBe('not_found');
  });

  it('keeps favorites personal, even in a shared team space', async () => {
    const team = await withPrincipal(h.db, alice.id, (tx) => createTeamSpace(tx, 'Family'));
    await withPrincipal(h.db, alice.id, (tx) =>
      setSpaceMember(tx, team, { type: 'user', id: bob.id }, 'viewer'),
    );
    const a = await photo(team, 'reunion.jpg');
    await lib.setFavorite(bob.id, a.id, true);
    expect((await lib.get(bob.id, a.id)).favorite).toBe(true);
    expect((await lib.get(alice.id, a.id)).favorite).toBe(false);
    // Bob can view (and heart) but not edit or trash.
    expect(await kind(lib.update(bob.id, a.id, { title: 'x' }))).toBe('forbidden');
    expect(await kind(lib.trash(bob.id, [a.id]))).toBe('forbidden');
  });

  it('moves to the trash and back; only owners delete for good', async () => {
    const team = await withPrincipal(h.db, alice.id, (tx) => createTeamSpace(tx, 'Trash test'));
    await withPrincipal(h.db, alice.id, (tx) =>
      setSpaceMember(tx, team, { type: 'user', id: bob.id }, 'editor'),
    );
    const a = await photo(team, 'blurry.jpg');
    expect(await lib.trash(bob.id, [a.id])).toBe(1);
    expect((await lib.timeline(alice.id, { spaceId: team })).items).toEqual([]);
    expect(
      (await lib.timeline(alice.id, { spaceId: team, trashed: true })).items.map((x) => x.id),
    ).toEqual([a.id]);
    await lib.restore(bob.id, [a.id]);
    expect((await lib.timeline(alice.id, { spaceId: team })).items.map((x) => x.id)).toEqual([
      a.id,
    ]);
    expect(await kind(lib.deletePermanently(bob.id, [a.id]))).toBe('forbidden');
    expect(await lib.deletePermanently(alice.id, [a.id])).toBe(1);
    expect(await kind(lib.get(alice.id, a.id))).toBe('not_found');
  });

  it('serves the original bytes from storage', async () => {
    const a = await photo(alice.space, 'original.jpg');
    const { stream } = await lib.openOriginal(alice.id, a.id);
    expect(Buffer.concat(await stream.body.toArray())).toEqual(a.bytes);
    expect(await kind(lib.openOriginal(bob.id, a.id))).toBe('not_found');
  });
});

describe('albums', () => {
  it('work without folders: deleting the source file doesn’t touch the album', async () => {
    const one = await photo(alice.space, 'one.jpg', {
      withFile: true,
      takenAt: new Date('2024-01-01'),
    });
    const two = await photo(alice.space, 'two.jpg', { takenAt: new Date('2024-01-02') });
    const album = await lib.createAlbum(alice.id, {
      spaceId: alice.space,
      title: 'Best of',
      assetIds: [two.id, one.id],
    });

    // The file is deleted from the file tree entirely…
    await withSystem(h.db, (tx) => tx.delete(schema.nodes).where(eq(schema.nodes.id, one.nodeId!)));
    // …and the album still has both, in the order they were added.
    const got = await lib.getAlbum(alice.id, album.id);
    expect(got.items.map((a) => a.originalName)).toEqual(['two.jpg', 'one.jpg']);
    expect((await lib.get(alice.id, one.id)).source).toBeNull();

    await lib.reorderAlbum(alice.id, album.id, [one.id, two.id]);
    expect((await lib.getAlbum(alice.id, album.id)).items.map((a) => a.originalName)).toEqual([
      'one.jpg',
      'two.jpg',
    ]);
    await lib.updateAlbum(alice.id, album.id, { coverAssetId: two.id });
    expect(
      (await lib.listAlbums(alice.id, alice.space)).find((x) => x.id === album.id),
    ).toMatchObject({
      coverAssetId: two.id,
      count: 2,
    });

    // Deleting the album keeps the photos.
    await lib.deleteAlbum(alice.id, album.id);
    expect((await lib.get(alice.id, one.id)).asset.id).toBe(one.id);
  });

  it('only hold items from their own library', async () => {
    const team = await withPrincipal(h.db, alice.id, (tx) => createTeamSpace(tx, 'Elsewhere'));
    const there = await photo(team, 'there.jpg');
    const album = await lib.createAlbum(alice.id, { spaceId: alice.space, title: 'Mine' });
    expect(await kind(lib.addToAlbum(alice.id, album.id, [there.id]))).toBe('invalid');
  });

  it('can be shared with someone, who then sees that album’s photos and nothing else', async () => {
    const shared = await photo(alice.space, 'shared.jpg');
    const secret = await photo(alice.space, 'secret.jpg');
    const album = await lib.createAlbum(alice.id, {
      spaceId: alice.space,
      title: 'Trip',
      assetIds: [shared.id],
    });
    expect(await kind(lib.getAlbum(bob.id, album.id))).toBe('not_found');
    await withPrincipal(h.db, alice.id, (tx) =>
      grantAccess(
        tx,
        { type: 'media.album', id: album.id },
        { type: 'user', id: bob.id },
        'viewer',
      ),
    );
    expect((await lib.getAlbum(bob.id, album.id)).items.map((a) => a.originalName)).toEqual([
      'shared.jpg',
    ]);
    expect((await lib.get(bob.id, shared.id)).asset.id).toBe(shared.id);
    expect(await kind(lib.get(bob.id, secret.id))).toBe('not_found');
    // Viewing isn't editing.
    expect(await kind(lib.addToAlbum(bob.id, album.id, [shared.id]))).toBe('forbidden');
  });

  it('group into collections', async () => {
    const trips = await lib.createCollection(alice.id, { spaceId: alice.space, title: 'Trips' });
    const album = await lib.createAlbum(alice.id, {
      spaceId: alice.space,
      title: 'Lisbon',
      collectionId: trips.id,
    });
    expect((await lib.listCollections(alice.id, alice.space)).map((c) => c.title)).toContain(
      'Trips',
    );
    await lib.deleteCollection(alice.id, trips.id);
    expect(
      (await lib.listAlbums(alice.id, alice.space)).find((a) => a.id === album.id)?.collectionId,
    ).toBeNull();
    expect(await kind(lib.deleteCollection(bob.id, trips.id))).toBe('not_found');
  });
});
