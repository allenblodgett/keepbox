import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createDb, schema, withSystem, type DbHandle } from '@keepbox/db';
import { LocalBlobStore, S3BlobStore, sealSecret } from '@keepbox/storage';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  collectGarbage,
  FilesService,
  StoragePools,
  UploadSessions,
  zipStream,
  type CompletedUpload,
} from './index.ts';

/** A completed Files upload (complete() can also finish Photos uploads). */
function asFile(r: CompletedUpload) {
  if (r.target !== 'files') throw new Error('expected a Files upload');
  return r;
}

const env = process.env;
const haveS3 = env.KEEPBOX_SKIP_S3_TESTS !== '1' && !!env.S3_ENDPOINT && !!env.S3_ACCESS_KEY_ID;
const SECRET = 'pool-test-app-secret-0123456789abcdefghij';
const POOL = `garage-${randomUUID().slice(0, 8)}`;
const noGrace = { trashDays: 30, keepVersions: 50, versionDays: 0, blobGraceHours: 0 };

let h: DbHandle;
let root: string;
let builtin: LocalBlobStore;
let pools: StoragePools;
let files: FilesService;
let bucket: S3BlobStore;
let user: { id: string; space: string };

const body = (s: string) => Readable.from([Buffer.from(s)]);
const read = async (r: Readable) => Buffer.concat(await r.toArray()).toString();
const poolOf = async (versionId: string) =>
  withSystem(h.db, async (tx) => {
    const [v] = await tx.select().from(schema.versions).where(eq(schema.versions.id, versionId));
    const [b] = await tx.select().from(schema.blobs).where(eq(schema.blobs.key, v!.blobKey));
    return { version: v!.storagePool, blob: b!.storagePool, key: v!.blobKey };
  });
const routeSpace = (pool: string | null) =>
  withSystem(h.db, (tx) =>
    tx.update(schema.spaces).set({ storagePool: pool }).where(eq(schema.spaces.id, user.space)),
  );
const upload = (name: string, content: string) =>
  files.upload(user.id, {
    spaceId: user.space,
    parentId: null,
    name,
    body: body(content),
    contentType: 'text/plain',
  });

describe.skipIf(!haveS3)('storage pools (Garage)', () => {
  beforeAll(async () => {
    h = createDb(inject('databaseUrl'));
    root = mkdtempSync(join(tmpdir(), 'cloud-pools-'));
    builtin = new LocalBlobStore(root);
    pools = new StoragePools(h.db, builtin, { appSecret: SECRET, ttlMs: 0 });
    files = new FilesService(h.db, pools);
    const settings = {
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION ?? 'garage',
      bucket: env.TEST_S3_FILES_BUCKET ?? 'cloud-test-files',
      forcePathStyle: true,
      serverSideEncryption: false,
    };
    bucket = new S3BlobStore({
      ...settings,
      endpoint: settings.endpoint!,
      accessKeyId: env.S3_ACCESS_KEY_ID!,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
    });
    await withSystem(h.db, async (tx) => {
      await tx.insert(schema.pools).values({
        id: POOL,
        name: 'Garage (test)',
        provider: 'garage',
        settings,
        credentials: sealSecret(
          SECRET,
          JSON.stringify({
            accessKeyId: env.S3_ACCESS_KEY_ID,
            secretAccessKey: env.S3_SECRET_ACCESS_KEY,
          }),
        ),
        accessKeyHint: env.S3_ACCESS_KEY_ID!.slice(-4),
      });
      const [u] = await tx
        .insert(schema.users)
        .values({
          email: `pools+${randomUUID().slice(0, 8)}@example.test`,
          displayName: 'Pool tester',
        })
        .returning();
      const [s] = await tx
        .insert(schema.spaces)
        .values({ kind: 'personal', name: 'Pool tester', ownerUserId: u!.id })
        .returning();
      await tx
        .insert(schema.spaceMembers)
        .values({ spaceId: s!.id, principalType: 'user', principalId: u!.id, role: 'owner' });
      user = { id: u!.id, space: s!.id };
    });
  });

  afterAll(async () => {
    for await (const o of bucket.list('blobs/')) await bucket.delete(o.key);
    await bucket.abortIncompleteUploads();
    bucket.destroy();
    await h.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('stores a routed space’s files in its pool, and reads them back from there', async () => {
    await routeSpace(POOL);
    const { node, version } = await upload('in-garage.txt', 'hello from garage');
    const where = await poolOf(version.id);
    expect(where).toMatchObject({ version: POOL, blob: POOL });
    expect(await bucket.head(where.key)).not.toBeNull();
    expect(await builtin.head(where.key)).toBeNull();
    expect(await read((await files.openContent(user.id, node.id)).stream.body)).toBe(
      'hello from garage',
    );
  });

  it('keeps old files where they are when a space moves to another pool', async () => {
    await routeSpace(POOL);
    const first = await upload('moving.txt', 'version one');
    await routeSpace(null);
    const second = await upload('moving.txt', 'version two');
    expect((await poolOf(first.version.id)).version).toBe(POOL);
    expect((await poolOf(second.version.id)).version).toBe('default');
    expect(
      await read(
        (await files.openContent(user.id, first.node.id, { versionId: first.version.id })).stream
          .body,
      ),
    ).toBe('version one');
    expect(await read((await files.openContent(user.id, first.node.id)).stream.body)).toBe(
      'version two',
    );
    // Restoring an old version reuses its blob, in its pool.
    const restored = await files.restoreVersion(user.id, first.node.id, first.version.id);
    expect(restored.storagePool).toBe(POOL);
  });

  it('uses the installation default, and skips pools that stopped accepting new files', async () => {
    await routeSpace(null);
    const set = (pool: string) =>
      withSystem(h.db, async (tx) => {
        const [row] = await tx.select().from(schema.instance);
        if (row) await tx.update(schema.instance).set({ defaultStoragePool: pool });
        else await tx.insert(schema.instance).values({ name: 'test', defaultStoragePool: pool });
      });
    try {
      await set(POOL);
      expect((await poolOf((await upload('default-routed.txt', 'x')).version.id)).version).toBe(
        POOL,
      );
      await routeSpace(POOL);
      await withSystem(h.db, (tx) =>
        tx.update(schema.pools).set({ acceptingWrites: false }).where(eq(schema.pools.id, POOL)),
      );
      expect((await poolOf((await upload('read-only-pool.txt', 'x')).version.id)).version).toBe(
        'default',
      );
    } finally {
      await withSystem(h.db, (tx) =>
        tx.update(schema.pools).set({ acceptingWrites: true }).where(eq(schema.pools.id, POOL)),
      );
      await set('default');
      await routeSpace(null);
    }
  });

  it('runs resumable uploads in the space’s pool', async () => {
    await routeSpace(POOL);
    const uploads = new UploadSessions(h.db, files, { minChunkSize: 5 * 1024 * 1024 });
    const content = 'resumable in a pool';
    const s = await uploads.create(user.id, {
      spaceId: user.space,
      parentId: null,
      name: 'session.txt',
      size: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
    });
    await uploads.putPart(user.id, s.session.id, 1, body(content), { size: content.length });
    const done = asFile(await uploads.complete(user.id, s.session.id));
    expect((await poolOf(done.version!.id)).blob).toBe(POOL);
    await routeSpace(null);
  });

  it('zips files from different pools together', async () => {
    const a = await upload('zip-a.txt', 'from the built-in pool');
    await routeSpace(POOL);
    const b = await upload('zip-b.txt', 'from garage');
    await routeSpace(null);
    const { entries } = await files.archiveEntries(user.id, [a.node.id, b.node.id]);
    expect(new Set(entries.map((e) => e.storagePool))).toEqual(new Set(['default', POOL]));
    const zip = zipStream(pools, entries);
    const bytes = Buffer.concat(await zip.body.toArray());
    expect(bytes.length).toBe(await zip.size);
    expect(bytes.includes(Buffer.from('from garage'))).toBe(true);
  });

  it('reclaims unreferenced blobs from the pool they live in, and protects pools in use', async () => {
    await routeSpace(POOL);
    const { node, version } = await upload('to-purge.txt', 'bye');
    await routeSpace(null);
    const { key } = await poolOf(version.id);
    await files.trash(user.id, node.id);
    await files.deletePermanently(user.id, node.id);
    await collectGarbage(h.db, pools, noGrace);
    expect(await bucket.head(key)).toBeNull();

    // A pool that still holds data can't be deleted.
    await expect(
      withSystem(h.db, (tx) => tx.delete(schema.pools).where(eq(schema.pools.id, POOL))),
    ).rejects.toThrow();
  });

  it('picks up changed credentials from another process', async () => {
    const other = new StoragePools(h.db, builtin, { appSecret: SECRET, ttlMs: 0 });
    const before = await other.store(POOL);
    await withSystem(h.db, (tx) =>
      tx.update(schema.pools).set({ updatedAt: new Date() }).where(eq(schema.pools.id, POOL)),
    );
    const after = await other.store(POOL);
    expect(after).not.toBe(before);
    expect(await other.store(POOL)).toBe(after);
  });
});
