import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { AuthzError } from '@keepbox/authz';
import { createDb, schema, withSystem, type DbHandle } from '@keepbox/db';
import { LocalBlobStore, S3BlobStore, type BlobStore } from '@keepbox/storage';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  expireUploadSessions,
  FilesService,
  QuotaExceededError,
  UploadSessions,
  type SessionStatus,
  type CompletedUpload,
} from './index.ts';

/** A completed Files upload (complete() can also finish Photos uploads). */
function asFile(r: CompletedUpload) {
  if (r.target !== 'files') throw new Error('expected a Files upload');
  return r;
}

const MiB = 1024 * 1024;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

interface Backend {
  name: string;
  chunk: number;
  make: () => Promise<{
    blobs: BlobStore;
    leftovers: () => Promise<number>;
    teardown: () => Promise<void>;
  }>;
}

const backends: Backend[] = [
  {
    name: 'local storage',
    chunk: 1 * MiB,
    make: async () => {
      const root = await mkdtemp(join(tmpdir(), 'cloud-uploads-'));
      const blobs = new LocalBlobStore(root);
      return {
        blobs,
        leftovers: async () => (await blobs.incompleteUploads()).length,
        teardown: () => rm(root, { recursive: true, force: true }),
      };
    },
  },
];
if (process.env.KEEPBOX_SKIP_S3_TESTS !== '1' && process.env.S3_ENDPOINT) {
  backends.push({
    name: 'S3 (Garage)',
    chunk: 5 * MiB,
    make: () => {
      const e = process.env;
      const blobs = new S3BlobStore({
        endpoint: e.S3_ENDPOINT!,
        region: e.S3_REGION ?? 'garage',
        // Its own bucket: the storage contract tests run in parallel on cloud-test.
        bucket: e.TEST_S3_FILES_BUCKET ?? 'cloud-test-files',
        accessKeyId: e.S3_ACCESS_KEY_ID!,
        secretAccessKey: e.S3_SECRET_ACCESS_KEY!,
        forcePathStyle: true,
      });
      return Promise.resolve({
        blobs,
        leftovers: async () => (await blobs.incompleteUploads()).length,
        teardown: async () => {
          await blobs.abortIncompleteUploads();
          blobs.destroy();
        },
      });
    },
  });
}

let h: DbHandle;
beforeAll(() => {
  h = createDb(inject('databaseUrl'), { max: 8 });
});
afterAll(() => h.close());

async function person(name: string) {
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

const kind = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) =>
      e instanceof QuotaExceededError
        ? 'quota'
        : e instanceof AuthzError
          ? e.kind
          : `other: ${String(e)}`,
  );

describe.each(backends)('resumable uploads on $name', (backend) => {
  let blobs: BlobStore;
  let leftovers: () => Promise<number>;
  let teardown: () => Promise<void>;
  let files: FilesService;
  let uploads: UploadSessions;
  let alice: { id: string; space: string };
  let bob: { id: string; space: string };
  const C = backend.chunk;

  beforeAll(async () => {
    ({ blobs, leftovers, teardown } = await backend.make());
    files = new FilesService(h.db, blobs);
    uploads = new UploadSessions(h.db, files, { minChunkSize: C });
    alice = await person('alice');
    bob = await person('bob');
  });
  afterAll(() => teardown());

  /** A file of 2.5 chunks, split the way the server asks. */
  function makeFile(size = Math.floor(2.5 * C)) {
    const data = randomBytes(size);
    const part = (n: number) => data.subarray((n - 1) * C, Math.min(n * C, size));
    return { data, part, size };
  }

  const send = (id: string, n: number, bytes: Buffer, sha256?: string) =>
    uploads.putPart(alice.id, id, n, Readable.from([bytes]), {
      size: bytes.length,
      ...(sha256 && { sha256 }),
    });

  const start = (
    f: { size: number; data: Buffer },
    name = `file-${randomUUID().slice(0, 6)}.bin`,
  ) =>
    uploads.create(alice.id, {
      spaceId: alice.space,
      parentId: null,
      name,
      size: f.size,
      sha256: sha(f.data),
    });

  const download = async (nodeId: string) =>
    Buffer.concat(await (await files.openContent(alice.id, nodeId)).stream.body.toArray());

  it('accepts parts in any order, reports what is missing, and publishes the verified file', async () => {
    const f = makeFile();
    const s = await start(f);
    expect(s.partCount).toBe(3);
    expect(s.session.chunkSize).toBe(C);

    await send(s.session.id, 3, f.part(3));
    const mid: SessionStatus = await send(s.session.id, 1, f.part(1));
    expect(mid.received).toEqual([1, 3]);
    expect(mid.nextPart).toBe(2);
    await send(s.session.id, 2, f.part(2), sha(f.part(2)));

    const result = asFile(await uploads.complete(alice.id, s.session.id));
    expect(result.created).toBe(true);
    expect(sha(await download(result.node.id))).toBe(sha(f.data));
    expect(await leftovers()).toBe(0);
  });

  it('recovers an interrupted upload: dropped connection, then a fresh API process', async () => {
    const f = makeFile();
    const s = await start(f);
    await send(s.session.id, 1, f.part(1));

    // The connection drops halfway through part 2.
    let pushed = 0;
    const dropping = new Readable({
      read() {
        if (pushed++ === 0) this.push(f.part(2).subarray(0, Math.floor(C / 2)));
        else this.destroy(new Error('connection reset'));
      },
    });
    await expect(
      uploads.putPart(alice.id, s.session.id, 2, dropping, { size: f.part(2).length }),
    ).rejects.toThrow();

    // "Restart": brand-new service instances that only know the session ID.
    const restarted = new UploadSessions(h.db, new FilesService(h.db, blobs), { minChunkSize: C });
    const status = await restarted.status(alice.id, s.session.id);
    expect(status.received).toEqual([1]);
    expect(status.nextPart).toBe(2);

    for (const n of [2, 3]) {
      await restarted.putPart(alice.id, s.session.id, n, Readable.from([f.part(n)]), {
        size: f.part(n).length,
      });
    }
    const result = asFile(await restarted.complete(alice.id, s.session.id));
    expect(sha(await download(result.node.id))).toBe(sha(f.data));
  });

  it('lets parts be retried and rejects corrupt ones without recording them', async () => {
    const f = makeFile();
    const s = await start(f);
    await send(s.session.id, 1, f.part(1));
    await send(s.session.id, 1, f.part(1)); // retry: harmless
    const corrupt = Buffer.from(f.part(2));
    corrupt[0] = corrupt[0]! ^ 0xff;
    expect(await kind(send(s.session.id, 2, corrupt, sha(f.part(2))))).toBe('invalid');
    expect((await uploads.status(alice.id, s.session.id)).received).toEqual([1]);
    await send(s.session.id, 2, f.part(2), sha(f.part(2)));
    await send(s.session.id, 3, f.part(3));
    await uploads.complete(alice.id, s.session.id);
  });

  it('validates part numbers and sizes, and refuses to complete with parts missing', async () => {
    const f = makeFile();
    const s = await start(f);
    expect(await kind(send(s.session.id, 4, f.part(3)))).toBe('invalid');
    expect(await kind(send(s.session.id, 1, f.part(1).subarray(1)))).toBe('invalid');
    await send(s.session.id, 1, f.part(1));
    expect(await kind(uploads.complete(alice.id, s.session.id))).toBe('invalid');
    await uploads.cancel(alice.id, s.session.id);
  });

  it('verifies the whole file before publishing, and publishes nothing on mismatch', async () => {
    const f = makeFile();
    const s = await uploads.create(alice.id, {
      spaceId: alice.space,
      parentId: null,
      name: 'mismatch.bin',
      size: f.size,
      sha256: sha(Buffer.from('a different file')),
    });
    for (const n of [1, 2, 3]) await send(s.session.id, n, f.part(n));
    expect(await kind(uploads.complete(alice.id, s.session.id))).toBe('invalid');
    expect((await uploads.status(alice.id, s.session.id)).session.status).toBe('failed');
    const names = (await files.list(alice.id, { spaceId: alice.space, parentId: null })).map(
      (n) => n.name,
    );
    expect(names).not.toContain('mismatch.bin');
    expect(await leftovers()).toBe(0);
  });

  it('can be completed again safely (e.g. after a lost response)', async () => {
    const f = makeFile();
    const s = await start(f);
    for (const n of [1, 2, 3]) await send(s.session.id, n, f.part(n));
    const first = asFile(await uploads.complete(alice.id, s.session.id));
    const again = asFile(await uploads.complete(alice.id, s.session.id));
    expect(again.node.id).toBe(first.node.id);
    expect((await files.versions(alice.id, first.node.id)).length).toBe(1);
  });

  it('keeps sessions private to the person who started them', async () => {
    const f = makeFile();
    const s = await start(f);
    expect(await kind(uploads.status(bob.id, s.session.id))).toBe('not_found');
    expect(
      await kind(
        uploads.putPart(bob.id, s.session.id, 1, Readable.from([f.part(1)]), {
          size: f.part(1).length,
        }),
      ),
    ).toBe('not_found');
    expect(await kind(uploads.cancel(bob.id, s.session.id))).toBe('not_found');
    await uploads.cancel(alice.id, s.session.id);
  });

  it('cancels cleanly, discarding every part', async () => {
    const before = await leftovers();
    const f = makeFile();
    const s = await start(f);
    await send(s.session.id, 1, f.part(1));
    await uploads.cancel(alice.id, s.session.id);
    expect(await leftovers()).toBe(before);
    expect(await kind(send(s.session.id, 2, f.part(2)))).toBe('invalid');
  });

  it('enforces quota, counting uploads in progress', async () => {
    const carol = await person('carol');
    await withSystem(h.db, (tx) =>
      tx
        .update(schema.spaces)
        .set({ quotaBytes: 3 * C })
        .where(eq(schema.spaces.id, carol.space)),
    );
    const create = (size: number, name: string) =>
      uploads.create(carol.id, { spaceId: carol.space, parentId: null, name, size });

    expect(await kind(create(4 * C, 'too-big.bin'))).toBe('quota');
    const first = await create(2 * C, 'a.bin'); // reserves 2 chunks
    expect(await kind(create(2 * C, 'b.bin'))).toBe('quota'); // reservation counts
    expect(
      await kind(
        files.upload(carol.id, {
          spaceId: carol.space,
          parentId: null,
          name: 'simple.bin',
          body: Readable.from([randomBytes(2 * C)]),
          expectedSize: 2 * C,
        }),
      ),
    ).toBe('quota');
    await uploads.cancel(carol.id, first.session.id); // releases the reservation
    const second = await create(2 * C, 'b.bin');

    const usage = await files.usage(carol.id, carol.space);
    expect(usage).toMatchObject({ used: 0, reserved: 2 * C, quota: 3 * C });
    await uploads.cancel(carol.id, second.session.id);
  });

  it('expires idle sessions, discarding parts and releasing reserved quota', async () => {
    const f = makeFile();
    const s = await start(f);
    await send(s.session.id, 1, f.part(1));
    await withSystem(h.db, (tx) =>
      tx
        .update(schema.uploadSessions)
        .set({ expiresAt: sql`now() - interval '1 minute'` })
        .where(eq(schema.uploadSessions.id, s.session.id)),
    );
    expect(await kind(send(s.session.id, 2, f.part(2)))).toBe('invalid');
    const before = (await files.usage(alice.id, alice.space)).reserved;
    expect(await expireUploadSessions(h.db, files.pools)).toBeGreaterThanOrEqual(1);
    expect((await uploads.status(alice.id, s.session.id)).session.status).toBe('expired');
    expect((await files.usage(alice.id, alice.space)).reserved).toBe(before - f.size);
    expect(await leftovers()).toBe(0);
  });
});
