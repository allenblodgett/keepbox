import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { AuthzError, grantAccess } from '@keepbox/authz';
import { createDb, schema, withPrincipal, withSystem, type DbHandle } from '@keepbox/db';
import { LocalBlobStore, newBlobKey } from '@keepbox/storage';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  collectGarbage,
  defaultRetention,
  FileConflictError,
  FilesService,
  pruneVersions,
  purgeTrashedAssets,
  purgeExpiredTrash,
  QuotaExceededError,
  UploadTooLargeError,
} from './index.ts';

let h: DbHandle;
let root: string;
let blobs: LocalBlobStore;
let files: FilesService;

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
      .returning({ id: schema.users.id });
    const [s] = await tx
      .insert(schema.spaces)
      .values({ kind: 'personal', name, ownerUserId: u!.id })
      .returning({ id: schema.spaces.id });
    await tx
      .insert(schema.spaceMembers)
      .values({ spaceId: s!.id, principalType: 'user', principalId: u!.id, role: 'owner' });
    return { id: u!.id, space: s!.id };
  });
}

const body = (s: string) => Readable.from([Buffer.from(s)]);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const read = async (r: Readable) => Buffer.concat(await r.toArray()).toString();
const upload = (
  who: Person,
  name: string,
  content: string,
  parentId: string | null = null,
  extra = {},
) =>
  files.upload(who.id, {
    spaceId: who.space,
    parentId,
    name,
    body: body(content),
    contentType: 'text/plain',
    ...extra,
  });
const download = async (who: Person, nodeId: string, versionId?: string) =>
  read((await files.openContent(who.id, nodeId, versionId ? { versionId } : {})).stream.body);
const kind = async (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) =>
      e instanceof AuthzError ? e.kind : e instanceof FileConflictError ? 'conflict' : String(e),
  );
const storedObjects = async () => {
  let n = 0;
  for await (const obj of blobs.list('blobs/')) if (obj.key) n++;
  return n;
};

beforeAll(async () => {
  h = createDb(inject('databaseUrl'), { max: 6 });
  root = await mkdtemp(join(tmpdir(), 'cloud-files-'));
  blobs = new LocalBlobStore(root);
  files = new FilesService(h.db, blobs);
  alice = await person('alice');
  bob = await person('bob');
});
afterAll(async () => {
  await h.close();
  await rm(root, { recursive: true, force: true });
});

describe('versions (acceptance: restore prior versions without data loss)', () => {
  it('keeps every version and restores an old one as a new version', async () => {
    const v1 = await upload(alice, 'notes.txt', 'first draft');
    const v2 = await upload(alice, 'notes.txt', 'second draft');
    const v3 = await upload(alice, 'notes.txt', 'third draft');
    expect(v1.created).toBe(true);
    expect(v2.created).toBe(false);
    expect(v3.node.id).toBe(v1.node.id);
    expect([v1, v2, v3].map((r) => r.version.versionNumber)).toEqual([1, 2, 3]);

    const restored = await files.restoreVersion(alice.id, v1.node.id, v1.version.id);
    expect(restored.versionNumber).toBe(4);
    expect(restored.restoredFromId).toBe(v1.version.id);
    expect(restored.sha256).toBe(sha('first draft'));

    // Current content is the restored text; every earlier version is intact.
    expect(await download(alice, v1.node.id)).toBe('first draft');
    expect(await download(alice, v1.node.id, v1.version.id)).toBe('first draft');
    expect(await download(alice, v1.node.id, v2.version.id)).toBe('second draft');
    expect(await download(alice, v1.node.id, v3.version.id)).toBe('third draft');
    const history = await files.versions(alice.id, v1.node.id);
    expect(history.map((v) => v.versionNumber)).toEqual([4, 3, 2, 1]);
  });

  it('shares storage between a restored version and its original (no copy)', async () => {
    const v1 = await upload(alice, 'big.bin', 'payload');
    await upload(alice, 'big.bin', 'other');
    const before = await storedObjects();
    const restored = await files.restoreVersion(alice.id, v1.node.id, v1.version.id);
    expect(restored.blobKey).toBe(v1.version.blobKey);
    expect(await storedObjects()).toBe(before);
  });

  it('rejects uploads whose checksum doesn’t match, leaving nothing behind', async () => {
    const before = await storedObjects();
    const result = await kind(
      upload(alice, 'corrupt.txt', 'actual bytes', null, { expectedSha256: sha('expected bytes') }),
    );
    expect(result).toBe('invalid');
    expect(await storedObjects()).toBe(before);
    const listed = await files.list(alice.id, { spaceId: alice.space, parentId: null });
    expect(listed.map((n) => n.name)).not.toContain('corrupt.txt');
  });

  it('cuts off a body of unknown length past the upload limit or quota, leaving nothing behind', async () => {
    const limited = new FilesService(h.db, blobs, { maxUploadBytes: 1_000 });
    const before = await storedObjects();
    const endless = () =>
      Readable.from(
        (function* () {
          for (let i = 0; i < 100; i++) yield Buffer.alloc(100, 7);
        })(),
      );
    const tooBig = await limited
      .upload(alice.id, { spaceId: alice.space, parentId: null, name: 'huge.bin', body: endless() })
      .catch((e: unknown) => e);
    expect(tooBig).toBeInstanceOf(UploadTooLargeError);
    // A declared size over the limit is refused before reading anything.
    const declared = await limited
      .upload(alice.id, {
        spaceId: alice.space,
        parentId: null,
        name: 'huge.bin',
        body: body('x'),
        expectedSize: 5_000,
      })
      .catch((e: unknown) => e);
    expect(declared).toBeInstanceOf(UploadTooLargeError);

    // The space's free quota limits it the same way.
    const carol = await person('carol');
    await withSystem(h.db, (tx) =>
      tx.update(schema.spaces).set({ quotaBytes: 500 }).where(eq(schema.spaces.id, carol.space)),
    );
    const overQuota = await files
      .upload(carol.id, { spaceId: carol.space, parentId: null, name: 'big.bin', body: endless() })
      .catch((e: unknown) => e);
    expect(overQuota).toBeInstanceOf(QuotaExceededError);
    const { node } = await files.upload(carol.id, {
      spaceId: carol.space,
      parentId: null,
      name: 'small.bin',
      body: body('fits'),
    });
    // And saving a new version of a file.
    const save = await files.saveVersion(carol.id, node.id, endless()).catch((e: unknown) => e);
    expect(save).toBeInstanceOf(QuotaExceededError);

    expect(await storedObjects()).toBe(before + 1);
    expect(await readdir(join(root, '.keepbox', '.tmp'))).toEqual([]);
  });

  it('serves byte ranges of a version', async () => {
    const { node } = await upload(alice, 'digits.txt', '0123456789');
    const { stream } = await files.openContent(alice.id, node.id, { range: { start: 3, end: 6 } });
    expect(await read(stream.body)).toBe('3456');
  });
});

describe('folders, names and moves', () => {
  it('keeps the tree in metadata only: rename and move never touch storage', async () => {
    const folder = await files.createFolder(
      alice.id,
      { spaceId: alice.space, parentId: null },
      'Projects',
    );
    const { node } = await upload(alice, 'plan.md', '# plan', folder.id);
    const before = await storedObjects();
    await files.rename(alice.id, node.id, 'roadmap.md');
    const moved = await files.move(alice.id, node.id, null);
    expect(moved.parentId).toBeNull();
    expect(moved.name).toBe('roadmap.md');
    expect(await storedObjects()).toBe(before);
    expect(await download(alice, node.id)).toBe('# plan');
  });

  it('refuses duplicate names, case-insensitively, unless asked to pick a free one', async () => {
    await upload(alice, 'Report.pdf', 'a');
    expect(
      await kind(
        files.createFolder(alice.id, { spaceId: alice.space, parentId: null }, 'report.PDF'),
      ),
    ).toBe('conflict');
    expect(await kind(upload(alice, 'report.pdf', 'b', null, { onConflict: 'fail' }))).toBe(
      'conflict',
    );
    const renamed = await upload(alice, 'report.pdf', 'c', null, { onConflict: 'rename' });
    expect(renamed.node.name).toBe('report (1).pdf');
    // No clash, no rename.
    const kept = await upload(alice, 'unique-name.pdf', 'd', null, { onConflict: 'rename' });
    expect(kept.node.name).toBe('unique-name.pdf');
  });

  it('rejects unsafe names and moving a folder into itself', async () => {
    for (const bad of [
      '',
      '..',
      'a/b',
      'tab\tname',
      'x'.repeat(256),
      // Disguised names (security review I4): bidi override, isolate, zero-width space, BOM.
      'invoice\u202Efdp.exe',
      'a\u2066b',
      'zero\u200Bwidth',
      'b\uFEFFom',
      'del\u007F',
    ]) {
      expect(
        await kind(files.createFolder(alice.id, { spaceId: alice.space, parentId: null }, bad)),
      ).toBe('invalid');
    }
    const outer = await files.createFolder(
      alice.id,
      { spaceId: alice.space, parentId: null },
      'Outer',
    );
    const inner = await files.createFolder(
      alice.id,
      { spaceId: alice.space, parentId: outer.id },
      'Inner',
    );
    expect(await kind(files.move(alice.id, outer.id, inner.id))).toBe('invalid');
  });
});

describe('breadcrumbs', () => {
  it('lists every ancestor, at any depth (regression: one-level folders failed)', async () => {
    const a = await files.createFolder(
      alice.id,
      { spaceId: alice.space, parentId: null },
      'Level A',
    );
    const b = await files.createFolder(
      alice.id,
      { spaceId: alice.space, parentId: a.id },
      'Level B',
    );
    const c = await files.createFolder(
      alice.id,
      { spaceId: alice.space, parentId: b.id },
      'Level C',
    );
    expect((await files.get(alice.id, a.id)).ancestors).toEqual([]);
    expect((await files.get(alice.id, b.id)).ancestors.map((x) => x.name)).toEqual(['Level A']);
    expect((await files.get(alice.id, c.id)).ancestors.map((x) => x.name)).toEqual([
      'Level A',
      'Level B',
    ]);
  });
});

describe('trash and restore', () => {
  it('trashes a folder with its contents and restores exactly that set', async () => {
    const folder = await files.createFolder(
      alice.id,
      { spaceId: alice.space, parentId: null },
      'Trip',
    );
    const keep = await upload(alice, 'a.jpg', 'A', folder.id);
    const earlier = await upload(alice, 'b.jpg', 'B', folder.id);
    await files.trash(alice.id, earlier.node.id); // trashed separately first
    await files.trash(alice.id, folder.id);

    const rootNames = (await files.list(alice.id, { spaceId: alice.space, parentId: null })).map(
      (n) => n.name,
    );
    expect(rootNames).not.toContain('Trip');
    const trash = (await files.listTrash(alice.id, alice.space)).map((n) => n.name);
    expect(trash).toEqual(expect.arrayContaining(['Trip', 'b.jpg']));
    expect(trash).not.toContain('a.jpg'); // only the item that was trashed is listed

    await files.restore(alice.id, folder.id);
    const inside = (await files.list(alice.id, { spaceId: alice.space, parentId: folder.id })).map(
      (n) => n.name,
    );
    expect(inside).toEqual(['a.jpg']); // b.jpg was trashed on its own, so it stays in the trash
    expect(await download(alice, keep.node.id)).toBe('A');
  });

  it('never overwrites on restore: a taken name gets “(restored)”', async () => {
    const original = await upload(alice, 'todo.txt', 'old');
    await files.trash(alice.id, original.node.id);
    await upload(alice, 'todo.txt', 'new');
    const restored = await files.restore(alice.id, original.node.id);
    expect(restored.name).toBe('todo (restored).txt');
    expect(await download(alice, restored.id)).toBe('old');
  });

  it('accepts colons and emoji joiners in names', async () => {
    for (const ok of ['Q3: plans', 'Family 👨‍👩‍👧']) {
      const folder = await files.createFolder(
        alice.id,
        { spaceId: alice.space, parentId: null },
        ok,
      );
      expect(folder.name).toBe(ok);
    }
  });

  it('restores to the space root only for people who may add items there', async () => {
    const folder = await files.createFolder(
      alice.id,
      { spaceId: alice.space, parentId: null },
      'Shared parent',
    );
    const file = await upload(alice, 'only-this.txt', 'x', folder.id);
    await withPrincipal(h.db, alice.id, (tx) =>
      grantAccess(
        tx,
        { type: 'files.node', id: file.node.id },
        { type: 'user', id: bob.id },
        'editor',
      ),
    );
    await files.trash(bob.id, file.node.id);
    await files.trash(alice.id, folder.id);
    // Bob may restore the file, but not into the root of Alice's space (security review L5).
    expect(await kind(files.restore(bob.id, file.node.id))).toBe('invalid');
    const restored = await files.restore(alice.id, file.node.id);
    expect(restored.parentId).toBeNull();
  });

  it('restores to the space root when the original folder is still in the trash', async () => {
    const folder = await files.createFolder(
      alice.id,
      { spaceId: alice.space, parentId: null },
      'Temp',
    );
    const file = await upload(alice, 'orphan.txt', 'x', folder.id);
    await files.trash(alice.id, file.node.id);
    await files.trash(alice.id, folder.id);
    const restored = await files.restore(alice.id, file.node.id);
    expect(restored.parentId).toBeNull();
    expect(restored.trashedAt).toBeNull();
  });

  it('permanently deleting a folder deletes everything inside it', async () => {
    const folder = await files.createFolder(
      alice.id,
      { spaceId: alice.space, parentId: null },
      'Gone',
    );
    const file = await upload(alice, 'inside.txt', 'x', folder.id);
    await files.trash(alice.id, folder.id);
    await files.deletePermanently(alice.id, folder.id);
    expect(await kind(files.get(alice.id, file.node.id))).toBe('not_found');
  });

  it('requires trashing before permanent deletion', async () => {
    const { node } = await upload(alice, 'live.txt', 'x');
    expect(await kind(files.deletePermanently(alice.id, node.id))).toBe('invalid');
  });
});

describe('permissions', () => {
  it('hides files from strangers and limits viewers to reading', async () => {
    const { node } = await upload(alice, 'shared.txt', 'hello bob');
    expect(await kind(download(bob, node.id))).toBe('not_found');

    await withPrincipal(h.db, alice.id, (tx) =>
      grantAccess(tx, { type: 'files.node', id: node.id }, { type: 'user', id: bob.id }, 'viewer'),
    );
    expect(await download(bob, node.id)).toBe('hello bob');
    expect(await kind(files.rename(bob.id, node.id, 'mine.txt'))).toBe('forbidden');
    expect(await kind(files.trash(bob.id, node.id))).toBe('forbidden');
    expect(await kind(upload(bob, 'x.txt', 'x', null, { spaceId: alice.space }))).toBe('not_found');
  });

  it('lists items shared with you, but not your own', async () => {
    const { node } = await upload(alice, 'for-bob.txt', 'hi bob');
    await upload(bob, 'bobs-own.txt', 'mine');
    expect((await files.sharedWithMe(bob.id)).map((n) => n.name)).not.toContain('for-bob.txt');
    await withPrincipal(h.db, alice.id, (tx) =>
      grantAccess(tx, { type: 'files.node', id: node.id }, { type: 'user', id: bob.id }, 'viewer'),
    );
    const shared = (await files.sharedWithMe(bob.id)).map((n) => n.name);
    expect(shared).toContain('for-bob.txt');
    expect(shared).not.toContain('bobs-own.txt');
  });

  it('lets editors trash but only owners delete permanently', async () => {
    const folder = await files.createFolder(
      alice.id,
      { spaceId: alice.space, parentId: null },
      'Team stuff',
    );
    const { node } = await upload(alice, 'doc.txt', 'x', folder.id);
    await withPrincipal(h.db, alice.id, (tx) =>
      grantAccess(
        tx,
        { type: 'files.node', id: folder.id },
        { type: 'user', id: bob.id },
        'editor',
      ),
    );
    await files.trash(bob.id, node.id);
    expect(await kind(files.deletePermanently(bob.id, node.id))).toBe('forbidden');
    await files.deletePermanently(alice.id, node.id);
  });
});

describe('retention and garbage collection', () => {
  const ago = (days: number) => sql`now() - make_interval(days => ${days})`;
  const noGrace = { ...defaultRetention, blobGraceHours: 0 };

  it('purges trash after the retention period, then reclaims its storage', async () => {
    const { node, version } = await upload(alice, 'old-trash.txt', 'bye');
    await files.trash(alice.id, node.id);
    expect(await purgeExpiredTrash(h.db)).toBe(0); // too recent
    await withSystem(h.db, (tx) =>
      tx
        .update(schema.nodes)
        .set({ trashedAt: ago(31) })
        .where(eq(schema.nodes.id, node.id)),
    );
    expect(await purgeExpiredTrash(h.db)).toBe(1);
    expect(await blobs.head(version.blobKey)).not.toBeNull(); // GC hasn't run yet
    await collectGarbage(h.db, blobs, noGrace);
    expect(await blobs.head(version.blobKey)).toBeNull();
  });

  it('never reclaims a blob that a version still references', async () => {
    const v1 = await upload(alice, 'keep.txt', 'precious');
    await upload(alice, 'keep.txt', 'newer');
    await files.restoreVersion(alice.id, v1.node.id, v1.version.id); // v3 shares v1's blob
    // Make v1 prunable (old and beyond keepVersions=1), then prune and collect.
    await withSystem(h.db, (tx) =>
      tx
        .update(schema.versions)
        .set({ createdAt: ago(60) })
        .where(eq(schema.versions.nodeId, v1.node.id)),
    );
    const pruned = await pruneVersions(h.db, { ...defaultRetention, keepVersions: 1 });
    expect(pruned).toBeGreaterThanOrEqual(2);
    await collectGarbage(h.db, blobs, noGrace);
    expect(await download(alice, v1.node.id)).toBe('precious');
    const remaining = await files.versions(alice.id, v1.node.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.versionNumber).toBe(3);
  });

  it('keeps XMP sidecars attached to library items (CLOUD-23)', async () => {
    const original = `blobs/zz/${randomUUID()}`;
    const sidecar = `blobs/zz/${randomUUID()}`;
    await blobs.put(original, body('the picture'));
    await blobs.put(sidecar, body('<x:xmpmeta/>'));
    await withSystem(h.db, async (tx) => {
      await tx.insert(schema.blobs).values([
        {
          key: original,
          sizeBytes: 11,
          sha256: createHash('sha256').update(randomUUID()).digest('hex'),
          createdAt: ago(60),
        },
        {
          key: sidecar,
          sizeBytes: 12,
          sha256: createHash('sha256').update(randomUUID()).digest('hex'),
          createdAt: ago(60),
        },
      ]);
      await tx.insert(schema.assets).values({
        spaceId: alice.space,
        kind: 'photo',
        blobKey: original,
        sidecarBlobKey: sidecar,
        sizeBytes: 11,
        sha256: createHash('sha256').update(randomUUID()).digest('hex'),
        mimeType: 'image/jpeg',
      });
    });
    await collectGarbage(h.db, blobs, noGrace);
    expect(await blobs.head(sidecar)).not.toBeNull();
    expect(await blobs.head(original)).not.toBeNull();
  });

  it('respects the grace period for blobs that aren’t referenced yet', async () => {
    const key = `blobs/zz/${randomUUID()}`;
    await blobs.put(key, body('in flight'));
    await withSystem(h.db, (tx) =>
      tx.insert(schema.blobs).values({ key, sizeBytes: 9, sha256: sha('in flight') }),
    );
    await collectGarbage(h.db, blobs); // default 24h grace
    expect(await blobs.head(key)).not.toBeNull();
    await collectGarbage(h.db, blobs, noGrace);
    expect(await blobs.head(key)).toBeNull();
  });

  it('empties the photo library trash after the retention period, then reclaims the original', async () => {
    const { version } = await upload(alice, 'old-photo.jpg', 'pixels');
    const [asset] = await withSystem(h.db, (tx) =>
      tx
        .insert(schema.assets)
        .values({
          spaceId: alice.space,
          kind: 'photo',
          blobKey: version.blobKey,
          sizeBytes: version.sizeBytes,
          sha256: version.sha256,
          mimeType: 'image/jpeg',
          trashedAt: new Date(Date.now() - 31 * 86_400_000),
        })
        .returning(),
    );
    expect(await purgeTrashedAssets(h.db, { ...noGrace, trashDays: 30 })).toBeGreaterThanOrEqual(1);
    const left = await withSystem(h.db, (tx) =>
      tx.select().from(schema.assets).where(eq(schema.assets.id, asset!.id)),
    );
    expect(left).toEqual([]);
  });

  it('removes objects that never made it into the ledger (crash mid-upload)', async () => {
    const key = newBlobKey();
    await blobs.put(key, body('orphan'));
    // Someone else's object in the same bucket: never touched.
    const foreign = `blobs/backup-${randomUUID()}.tar`;
    await blobs.put(foreign, body('not ours'));
    await collectGarbage(h.db, blobs, noGrace);
    expect(await blobs.head(key)).toBeNull();
    expect(await blobs.head(foreign)).not.toBeNull();
    await blobs.delete(foreign);
  });
});
