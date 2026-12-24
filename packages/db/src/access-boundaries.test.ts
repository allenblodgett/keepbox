import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  createNode,
  expectPgError,
  registerBlobs,
  RLS_VIOLATION,
  seedWorld,
  SHA,
  type World,
} from '../test/fixtures.ts';
import {
  assertRowSecurityEnforced,
  createDb,
  elevated,
  withPrincipal,
  withSystem,
  type DbHandle,
} from './index.ts';
import { albumItems, albums, assets, docs, grants, nodes, versions } from './schema/index.ts';

let handle: DbHandle;
let w: World;

beforeAll(async () => {
  handle = createDb(inject('databaseUrl'), { max: 4 });
  w = await seedWorld(handle.db);
  await registerBlobs(handle.db, 'blob-1', 'evil', 'p1', 'p2', 'b1');
});
afterAll(() => handle.close());

const as = <T>(user: string, fn: Parameters<typeof withPrincipal<T>>[2]) =>
  withPrincipal(handle.db, user, fn);
const system = <T>(fn: Parameters<typeof withSystem<T>>[1]) => withSystem(handle.db, fn);

const visibleNode = (user: string, id: string) =>
  as(user, (tx) => tx.select({ id: nodes.id }).from(nodes).where(eq(nodes.id, id))).then(
    (rows) => rows.length === 1,
  );

describe('database role', () => {
  it('is subject to row-level security (not a superuser or BYPASSRLS)', async () => {
    await expect(assertRowSecurityEnforced(handle.db)).resolves.toBeUndefined();
  });
});

describe('elevated()', () => {
  it('keeps system work system work, and ends privileges inside user work', async () => {
    const isSystem = async (tx: Parameters<Parameters<typeof withSystem>[1]>[0]) =>
      (await tx.execute<{ s: boolean }>(sql`select authz.is_system() as s`))[0]!.s;
    await withSystem(handle.db, async (tx) => {
      await elevated(tx, () => Promise.resolve());
      expect(await isSystem(tx)).toBe(true);
    });
    await withPrincipal(handle.db, w.alice, async (tx) => {
      expect(await elevated(tx, () => isSystem(tx))).toBe(true);
      expect(await isSystem(tx)).toBe(false);
    });
  });
});

describe('private files', () => {
  let folder: { id: string };
  let file: { id: string };

  beforeAll(async () => {
    await as(w.alice, async (tx) => {
      folder = await createNode(tx, { spaceId: w.personal.alice, name: 'Taxes' });
      file = await createNode(tx, {
        spaceId: w.personal.alice,
        parentId: folder.id,
        kind: 'file',
        name: 'return.pdf',
      });
      await tx
        .insert(versions)
        .values({ nodeId: file.id, blobKey: 'blob-1', sizeBytes: 10, sha256: SHA });
    });
  });

  it('are visible to their owner', async () => {
    expect(await visibleNode(w.alice, file.id)).toBe(true);
  });

  it('are invisible to other users, by ID and in listings', async () => {
    expect(await visibleNode(w.bob, file.id)).toBe(false);
    const listing = await as(w.bob, (tx) =>
      tx.select().from(nodes).where(eq(nodes.spaceId, w.personal.alice)),
    );
    expect(listing).toEqual([]);
    const allVisibleToBob = await as(w.bob, (tx) => tx.select({ id: nodes.id }).from(nodes));
    expect(allVisibleToBob.map((n) => n.id)).not.toContain(file.id);
  });

  it('cannot be renamed or deleted by other users', async () => {
    const renamed = await as(w.bob, (tx) =>
      tx.update(nodes).set({ name: 'pwned' }).where(eq(nodes.id, file.id)).returning(),
    );
    const deleted = await as(w.bob, (tx) =>
      tx.delete(nodes).where(eq(nodes.id, file.id)).returning(),
    );
    expect(renamed).toEqual([]);
    expect(deleted).toEqual([]);
    const [row] = await system((tx) => tx.select().from(nodes).where(eq(nodes.id, file.id)));
    expect(row?.name).toBe('return.pdf');
  });

  it("rejects writing into another user's space", async () => {
    await expectPgError(
      as(w.bob, (tx) => createNode(tx, { spaceId: w.personal.alice, name: 'planted' })),
      RLS_VIOLATION,
    );
  });

  it("treats another user's folder as nonexistent when used as a parent", async () => {
    await expectPgError(
      as(w.bob, (tx) =>
        createNode(tx, { spaceId: w.personal.alice, parentId: folder.id, name: 'planted' }),
      ),
      '23503',
    );
  });

  it('hides file versions and blocks adding versions', async () => {
    const seen = await as(w.bob, (tx) =>
      tx.select().from(versions).where(eq(versions.nodeId, file.id)),
    );
    expect(seen).toEqual([]);
    await expectPgError(
      as(w.bob, (tx) =>
        tx.insert(versions).values({ nodeId: file.id, blobKey: 'evil', sizeBytes: 1, sha256: SHA }),
      ),
      // The version-numbering trigger can't see the file, so it reports it as missing.
      '23503',
    );
  });

  it('keeps versions immutable, even for the owner', async () => {
    const updated = await as(w.alice, (tx) =>
      tx
        .update(versions)
        .set({ blobKey: 'swapped' })
        .where(eq(versions.nodeId, file.id))
        .returning(),
    );
    expect(updated).toEqual([]);
  });

  it('fails closed when no principal is set', async () => {
    const rows = await handle.db.select().from(nodes).where(eq(nodes.id, file.id));
    expect(rows).toEqual([]);
    await expectPgError(
      handle.db.insert(nodes).values({ spaceId: w.personal.alice, kind: 'folder', name: 'x' }),
      RLS_VIOLATION,
    );
  });

  it('is fully visible to explicit system work', async () => {
    const rows = await system((tx) => tx.select().from(nodes).where(eq(nodes.id, file.id)));
    expect(rows).toHaveLength(1);
  });
});

describe('team spaces', () => {
  let doc: { id: string };

  beforeAll(async () => {
    doc = await as(w.alice, (tx) =>
      createNode(tx, { spaceId: w.team, kind: 'file', name: 'plan.md' }),
    );
  });

  it('let group members read according to their role', async () => {
    expect(await visibleNode(w.carol, doc.id)).toBe(true);
  });

  it('stop viewers from writing', async () => {
    const renamed = await as(w.carol, (tx) =>
      tx.update(nodes).set({ name: 'carol-was-here' }).where(eq(nodes.id, doc.id)).returning(),
    );
    expect(renamed).toEqual([]);
    await expectPgError(
      as(w.carol, (tx) => createNode(tx, { spaceId: w.team, name: 'new' })),
      RLS_VIOLATION,
    );
  });

  it('stay invisible to non-members', async () => {
    expect(await visibleNode(w.bob, doc.id)).toBe(false);
  });
});

describe('sharing with grants', () => {
  let shared: { id: string };
  let nested: { id: string };
  let deep: { id: string };
  let sibling: { id: string };

  beforeAll(async () => {
    await as(w.alice, async (tx) => {
      shared = await createNode(tx, { spaceId: w.personal.alice, name: 'Trip photos' });
      const sub = await createNode(tx, {
        spaceId: w.personal.alice,
        parentId: shared.id,
        name: 'Day 1',
      });
      nested = sub;
      deep = await createNode(tx, {
        spaceId: w.personal.alice,
        parentId: sub.id,
        kind: 'file',
        name: 'beach.jpg',
      });
      sibling = await createNode(tx, { spaceId: w.personal.alice, name: 'Private journal' });
    });
  });

  const grant = (role: 'viewer' | 'editor', expiresAt?: Date) =>
    system((tx) =>
      tx
        .insert(grants)
        .values({
          resourceType: 'files.node',
          resourceId: shared.id,
          principalType: 'user',
          principalId: w.bob,
          role,
          grantedBy: w.alice,
          expiresAt: expiresAt ?? null,
        })
        .onConflictDoUpdate({
          target: [grants.resourceType, grants.resourceId, grants.principalId],
          set: { role, expiresAt: expiresAt ?? null },
        }),
    );
  const revoke = () =>
    system((tx) =>
      tx.delete(grants).where(and(eq(grants.resourceId, shared.id), eq(grants.principalId, w.bob))),
    );

  it('expose the shared folder and everything beneath it, and nothing else', async () => {
    await grant('viewer');
    expect(await visibleNode(w.bob, shared.id)).toBe(true);
    expect(await visibleNode(w.bob, nested.id)).toBe(true);
    expect(await visibleNode(w.bob, deep.id)).toBe(true);
    expect(await visibleNode(w.bob, sibling.id)).toBe(false);
    expect(await visibleNode(w.carol, deep.id)).toBe(false);
    await revoke();
  });

  it('give viewers read-only access', async () => {
    await grant('viewer');
    const renamed = await as(w.bob, (tx) =>
      tx.update(nodes).set({ name: 'x.jpg' }).where(eq(nodes.id, deep.id)).returning(),
    );
    expect(renamed).toEqual([]);
    await revoke();
  });

  it('let editors change and add inside the shared folder only', async () => {
    await grant('editor');
    const renamed = await as(w.bob, (tx) =>
      tx.update(nodes).set({ name: 'sunset.jpg' }).where(eq(nodes.id, deep.id)).returning(),
    );
    expect(renamed).toHaveLength(1);
    const added = await as(w.bob, (tx) =>
      createNode(tx, {
        spaceId: w.personal.alice,
        parentId: nested.id,
        kind: 'file',
        name: 'bob.jpg',
      }),
    );
    expect(added.path).toEqual([shared.id, nested.id]);
    await expectPgError(
      as(w.bob, (tx) => createNode(tx, { spaceId: w.personal.alice, name: 'top-level' })),
      RLS_VIOLATION,
    );
    await revoke();
  });

  it('stop working once expired', async () => {
    await grant('viewer', new Date(Date.now() - 1000));
    expect(await visibleNode(w.bob, deep.id)).toBe(false);
    await revoke();
  });

  it('stop working once revoked', async () => {
    await grant('viewer');
    await revoke();
    expect(await visibleNode(w.bob, shared.id)).toBe(false);
  });

  it('apply to group members', async () => {
    await system((tx) =>
      tx.insert(grants).values({
        resourceType: 'files.node',
        resourceId: shared.id,
        principalType: 'group',
        principalId: w.design,
        role: 'viewer',
      }),
    );
    expect(await visibleNode(w.carol, deep.id)).toBe(true);
    await system((tx) => tx.delete(grants).where(eq(grants.principalId, w.design)));
  });
});

describe('folder tree integrity', () => {
  it('rewrites descendant paths when a folder moves', async () => {
    await as(w.alice, async (tx) => {
      const a = await createNode(tx, { spaceId: w.personal.alice, name: 'A' });
      const b = await createNode(tx, { spaceId: w.personal.alice, name: 'B' });
      const child = await createNode(tx, {
        spaceId: w.personal.alice,
        parentId: a.id,
        name: 'child',
      });
      const leaf = await createNode(tx, {
        spaceId: w.personal.alice,
        parentId: child.id,
        kind: 'file',
        name: 'leaf.txt',
      });
      await tx.update(nodes).set({ parentId: b.id }).where(eq(nodes.id, child.id));
      const [moved] = await tx.select().from(nodes).where(eq(nodes.id, leaf.id));
      expect(moved?.path).toEqual([b.id, child.id]);
    });
  });

  it('rejects cycles, cross-space moves and files as parents', async () => {
    const ids = await as(w.alice, async (tx) => {
      const top = await createNode(tx, { spaceId: w.personal.alice, name: 'Top' });
      const inner = await createNode(tx, {
        spaceId: w.personal.alice,
        parentId: top.id,
        name: 'Inner',
      });
      const file = await createNode(tx, { spaceId: w.personal.alice, kind: 'file', name: 'f.txt' });
      return { top: top.id, inner: inner.id, file: file.id };
    });
    await expectPgError(
      as(w.alice, (tx) =>
        tx.update(nodes).set({ parentId: ids.inner }).where(eq(nodes.id, ids.top)),
      ),
      '23514',
    );
    await expectPgError(
      as(w.alice, (tx) => tx.update(nodes).set({ spaceId: w.team }).where(eq(nodes.id, ids.top))),
      '23514',
    );
    await expectPgError(
      as(w.alice, (tx) =>
        createNode(tx, { spaceId: w.personal.alice, parentId: ids.file, name: 'under-file' }),
      ),
      '23514',
    );
  });

  it('enforces unique names among siblings (case-insensitive)', async () => {
    await as(w.alice, (tx) => createNode(tx, { spaceId: w.personal.alice, name: 'Dup' }));
    await expectPgError(
      as(w.alice, (tx) => createNode(tx, { spaceId: w.personal.alice, name: 'dup' })),
      '23505',
    );
  });
});

describe('photo library', () => {
  let albumId: string;
  let inAlbum: string;
  let notInAlbum: string;
  let bobsAsset: string;

  beforeAll(async () => {
    const asset = (spaceId: string, key: string) => ({
      spaceId,
      kind: 'photo' as const,
      blobKey: key,
      sizeBytes: 100,
      // Distinct content per photo: a space holds each content once (CLOUD-22).
      sha256: createHash('sha256').update(key).digest('hex'),
      mimeType: 'image/jpeg',
    });
    await as(w.alice, async (tx) => {
      const [a1, a2] = await tx
        .insert(assets)
        .values([asset(w.personal.alice, 'p1'), asset(w.personal.alice, 'p2')])
        .returning({ id: assets.id });
      inAlbum = a1!.id;
      notInAlbum = a2!.id;
      const [album] = await tx
        .insert(albums)
        .values({ spaceId: w.personal.alice, title: 'Holiday' })
        .returning({ id: albums.id });
      albumId = album!.id;
      await tx.insert(albumItems).values({ albumId, assetId: inAlbum });
    });
    [{ id: bobsAsset }] = (await as(w.bob, (tx) =>
      tx.insert(assets).values(asset(w.personal.bob, 'b1')).returning({ id: assets.id }),
    )) as [{ id: string }];
  });

  const bobSees = () =>
    as(w.bob, (tx) => tx.select({ id: assets.id }).from(assets)).then((r) => r.map((a) => a.id));

  it("keeps a user's assets private by default", async () => {
    const seen = await bobSees();
    expect(seen).toContain(bobsAsset);
    expect(seen).not.toContain(inAlbum);
    expect(seen).not.toContain(notInAlbum);
  });

  it('exposes only the assets in a shared album', async () => {
    await system((tx) =>
      tx.insert(grants).values({
        resourceType: 'media.album',
        resourceId: albumId,
        principalType: 'user',
        principalId: w.bob,
        role: 'viewer',
      }),
    );
    const seen = await bobSees();
    expect(seen).toContain(inAlbum);
    expect(seen).not.toContain(notInAlbum);
    const items = await as(w.bob, (tx) =>
      tx.select().from(albumItems).where(eq(albumItems.albumId, albumId)),
    );
    expect(items).toHaveLength(1);
  });

  it('stops album viewers from changing album contents', async () => {
    await expectPgError(
      as(w.bob, (tx) => tx.insert(albumItems).values({ albumId, assetId: bobsAsset })),
      RLS_VIOLATION,
    );
  });

  it("stops anyone from adding assets they can't see", async () => {
    await system((tx) =>
      tx.update(grants).set({ role: 'editor' }).where(eq(grants.resourceId, albumId)),
    );
    await expectPgError(
      as(w.bob, (tx) => tx.insert(albumItems).values({ albumId, assetId: notInAlbum })),
      RLS_VIOLATION,
    );
    // As an album editor, bob may add his own photo.
    await as(w.bob, (tx) => tx.insert(albumItems).values({ albumId, assetId: bobsAsset }));
  });
});

describe('documents', () => {
  let docId: string;

  beforeAll(async () => {
    [{ id: docId }] = (await as(w.alice, (tx) =>
      tx
        .insert(docs)
        .values({ spaceId: w.personal.alice, kind: 'text', title: 'Draft' })
        .returning({ id: docs.id }),
    )) as [{ id: string }];
  });

  const bobReads = () => as(w.bob, (tx) => tx.select().from(docs).where(eq(docs.id, docId)));
  const bobRenames = () =>
    as(w.bob, (tx) =>
      tx.update(docs).set({ title: 'Edited' }).where(eq(docs.id, docId)).returning(),
    );

  it('are private by default', async () => {
    expect(await bobReads()).toEqual([]);
    expect(await bobRenames()).toEqual([]);
  });

  it('follow grant roles', async () => {
    await system((tx) =>
      tx.insert(grants).values({
        resourceType: 'documents.document',
        resourceId: docId,
        principalType: 'user',
        principalId: w.bob,
        role: 'viewer',
      }),
    );
    expect(await bobReads()).toHaveLength(1);
    expect(await bobRenames()).toEqual([]);

    await system((tx) =>
      tx.update(grants).set({ role: 'editor' }).where(eq(grants.resourceId, docId)),
    );
    expect(await bobRenames()).toHaveLength(1);
  });
});
