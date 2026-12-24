import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createDb, schema, withSystem, type DbHandle } from '@keepbox/db';
import { StoragePools } from '@keepbox/files';
import { createLogger } from '@keepbox/logger';
import { RenderError, type Renderer } from '@keepbox/media';
import {
  closeQueues,
  createConnection,
  createQueues,
  publishEvent,
  relayOutboxBatch,
  startWorker,
  type Queues,
} from '@keepbox/queue';
import { LocalBlobStore, newBlobKey } from '@keepbox/storage';
import type { Worker } from 'bullmq';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { mediaDerivativeHandlers } from './media-derivatives.ts';

let handle: DbHandle;
let connection: ReturnType<typeof createConnection>;
let queues: Queues;
let worker: Worker;
let root: string;
let blobs: LocalBlobStore;
let space: string;
/** What the stand-in renderer does on each call, in order. */
const script: ('fail-transient' | 'undecodable' | 'ok')[] = [];
let calls = 0;

const stub = {
  renderPhoto: async (_input: string, out: string) => {
    calls++;
    const step = script.shift() ?? 'ok';
    if (step === 'fail-transient') throw new Error('ENOSPC: no space left on device');
    if (step === 'undecodable') throw new RenderError('No way to decode broken.jpg for previews');
    const { writeFileSync } = await import('node:fs');
    return (['thumb', 'preview'] as const).map((kind) => {
      const path = join(out, `${kind}.webp`);
      writeFileSync(path, kind);
      return { kind, recipe: 1, path, mimeType: 'image/webp', width: 1, height: 1 };
    });
  },
  renderVideo: () => Promise.reject(new Error('not used')),
  close: () => Promise.resolve(),
} as unknown as Renderer;

beforeAll(async () => {
  handle = createDb(inject('databaseUrl'), { max: 6 });
  connection = createConnection(inject('valkeyUrl'));
  const prefix = `cloud-test-${randomUUID().slice(0, 8)}`;
  // Fast retries for the test: 3 attempts, 20 ms apart.
  queues = createQueues(connection, prefix, { previews: { attempts: 3, backoffMs: 20 } });
  root = mkdtempSync(join(tmpdir(), 'cloud-derivatives-'));
  blobs = new LocalBlobStore(root);
  const pools = new StoragePools(handle.db, blobs);
  worker = startWorker({
    db: handle.db,
    connection,
    prefix,
    queue: 'previews',
    handlers: mediaDerivativeHandlers({
      db: handle.db,
      pools,
      renderer: stub,
      scratchDir: join(root, 'scratch'),
    }),
    logger: createLogger({ service: 'worker-test', level: 'silent' }),
    concurrency: 1,
  });
  space = await withSystem(handle.db, async (tx) => {
    const [u] = await tx
      .insert(schema.users)
      .values({ email: `r+${randomUUID().slice(0, 8)}@example.test`, displayName: 'r' })
      .returning();
    const [s] = await tx
      .insert(schema.spaces)
      .values({ kind: 'personal', name: 'r', ownerUserId: u!.id })
      .returning();
    return s!.id;
  });
});

afterAll(async () => {
  await worker.close();
  await queues.get('previews')!.obliterate({ force: true });
  await closeQueues(queues);
  connection.disconnect();
  await handle.close();
  rmSync(root, { recursive: true, force: true });
});

async function asset() {
  const bytes = Buffer.from(randomUUID());
  const key = newBlobKey();
  await blobs.put(key, Readable.from([bytes]));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return withSystem(handle.db, async (tx) => {
    await tx.insert(schema.blobs).values({ key, sizeBytes: bytes.length, sha256 });
    const [a] = await tx
      .insert(schema.assets)
      .values({
        spaceId: space,
        kind: 'photo',
        blobKey: key,
        sizeBytes: bytes.length,
        sha256,
        mimeType: 'image/jpeg',
        originalName: 'x.jpg',
      })
      .returning();
    await publishEvent(tx, 'media.derivatives.requested@v1', { assetId: a!.id, force: false });
    return a!.id;
  });
}

async function settled(id: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    while ((await relayOutboxBatch(handle.db, queues)) > 0);
    const [a] = await withSystem(handle.db, (tx) =>
      tx.select().from(schema.assets).where(eq(schema.assets.id, id)),
    );
    if (a?.derivativesAt) return a;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('preview rendering jobs', () => {
  it('retry transient failures and then succeed', async () => {
    script.push('fail-transient', 'ok');
    calls = 0;
    const a = await settled(await asset());
    expect(calls).toBe(2);
    expect(a.derivativesError).toBeNull();
    const rows = await withSystem(handle.db, (tx) =>
      tx.select().from(schema.derivatives).where(eq(schema.derivatives.assetId, a.id)),
    );
    expect(rows.map((r) => r.kind).sort()).toEqual(['preview', 'thumb']);
  });

  it('record files nothing can decode, without retrying', async () => {
    script.push('undecodable');
    calls = 0;
    const a = await settled(await asset());
    expect(calls).toBe(1);
    expect(a.derivativesError).toMatch(/No way to decode/);
  });

  it('skip work when current renditions already exist', async () => {
    const id = await asset();
    await settled(id);
    calls = 0;
    await withSystem(handle.db, (tx) =>
      publishEvent(tx, 'media.derivatives.requested@v1', { assetId: id, force: false }),
    );
    while ((await relayOutboxBatch(handle.db, queues)) > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toBe(0);
  });
});
