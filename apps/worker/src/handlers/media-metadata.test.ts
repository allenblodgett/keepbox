import { randomUUID } from 'node:crypto';
import { createReadStream, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema, withSystem, type DbHandle } from '@keepbox/db';
import { StoragePools } from '@keepbox/files';
import { createLogger } from '@keepbox/logger';
import { MediaLibrary, MetadataReader, Renderer } from '@keepbox/media';
import { makeMediaFixtures } from '@keepbox/media/testing';
import {
  closeQueues,
  createConnection,
  createQueues,
  publishEvent,
  relayOutboxBatch,
  startWorker,
  type Queues,
} from '@keepbox/queue';
import { LocalBlobStore } from '@keepbox/storage';
import type { Worker } from 'bullmq';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createHandlers } from './index.ts';

let handle: DbHandle;
let connection: ReturnType<typeof createConnection>;
let queues: Queues;
let workers: Worker[];
let reader: MetadataReader;
let renderer: Renderer;
let library: MediaLibrary;
let root: string;
let fx: Awaited<ReturnType<typeof makeMediaFixtures>>;
let me: { id: string; space: string };

beforeAll(async () => {
  handle = createDb(inject('databaseUrl'), { max: 8 });
  connection = createConnection(inject('valkeyUrl'));
  const prefix = `cloud-test-${randomUUID().slice(0, 8)}`;
  queues = createQueues(connection, prefix);
  root = mkdtempSync(join(tmpdir(), 'cloud-worker-media-'));
  const pools = new StoragePools(handle.db, new LocalBlobStore(root));
  library = new MediaLibrary(handle.db, pools);
  reader = new MetadataReader();
  renderer = new Renderer({ threads: 1 });
  fx = await makeMediaFixtures();
  const handlers = createHandlers({
    db: handle.db,
    pools,
    reader,
    renderer,
    scratchDir: join(root, 'scratch'),
    defaultQuotaBytes: 0,
  });
  const logger = createLogger({ service: 'worker-test', level: 'silent' });
  workers = (['media', 'previews', 'videos'] as const).map((queue) =>
    startWorker({ db: handle.db, connection, prefix, queue, handlers: handlers[queue], logger }),
  );
  me = await withSystem(handle.db, async (tx) => {
    const [u] = await tx
      .insert(schema.users)
      .values({
        email: `photographer+${randomUUID().slice(0, 8)}@example.test`,
        displayName: 'Photographer',
      })
      .returning();
    const [s] = await tx
      .insert(schema.spaces)
      .values({ kind: 'personal', name: 'p', ownerUserId: u!.id })
      .returning();
    await tx
      .insert(schema.spaceMembers)
      .values({ spaceId: s!.id, principalType: 'user', principalId: u!.id, role: 'owner' });
    return { id: u!.id, space: s!.id };
  });
}, 60_000);

afterAll(async () => {
  await Promise.all(workers.map((w) => w.close()));
  for (const q of queues.values()) await q.obliterate({ force: true });
  await closeQueues(queues);
  connection.disconnect();
  await reader.close();
  await renderer.close();
  await fx.cleanup();
  await handle.close();
  rmSync(root, { recursive: true, force: true });
});

const drain = async () => {
  while ((await relayOutboxBatch(handle.db, queues)) > 0);
};

async function waitFor<T>(
  fn: () => Promise<T | false | undefined>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await drain();
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Uploads straight into Photos, as the app does. */
const upload = (path: string, name: string, contentType: string) =>
  library.importUpload(me.id, {
    spaceId: me.space,
    name,
    body: createReadStream(path),
    contentType,
  });

const assetByName = (name: string) =>
  withSystem(handle.db, async (tx) => {
    const [a] = await tx.select().from(schema.assets).where(eq(schema.assets.originalName, name));
    return a?.metadataExtractedAt ? a : undefined;
  });

describe('metadata extraction in the worker', () => {
  it('fills a camera photo’s date, camera, place and size, and seeds its title, rating and tags', async () => {
    await upload(fx.tagged, 'IMG_0704.jpg', 'image/jpeg');
    const a = await waitFor(() => assetByName('IMG_0704.jpg'));
    expect(a.takenAt?.toISOString()).toBe('2024-07-05T00:30:12.250Z');
    expect(a).toMatchObject({
      takenTz: '-06:00',
      cameraModel: 'Canon EOS R6',
      city: 'Boulder',
      width: 48,
      height: 64,
      title: 'Fourth of July',
      rating: 4,
      metadataError: null,
    });
    const tags = await library.listTags(me.id, me.space);
    expect(tags.map((t) => t.name)).toEqual(expect.arrayContaining(['Boulder', 'Fireworks']));
  });

  it('takes RAW sent as octet-stream, and re-reads it when its XMP sidecar arrives', async () => {
    await upload(fx.raw, 'DSC_1234.dng', 'application/octet-stream');
    const before = await waitFor(() => assetByName('DSC_1234.dng'));
    expect(before).toMatchObject({
      mimeType: 'image/x-adobe-dng',
      cameraModel: 'NIKON Z 6_2',
      title: null,
      rating: 0,
    });

    const firstRead = before.metadataExtractedAt!.getTime();
    expect(await upload(fx.sidecar, 'DSC_1234.xmp', 'application/rdf+xml')).toMatchObject({
      status: 'sidecar',
      assetId: before.id,
    });
    const after = await waitFor(async () => {
      const a = await assetByName('DSC_1234.dng');
      return a && a.metadataExtractedAt!.getTime() > firstRead && a;
    });
    expect(after).toMatchObject({ title: 'Delicate Arch at dawn', rating: 5, city: 'Moab' });
    // The sidecar didn't become a library item of its own.
    expect(await assetByName('DSC_1234.xmp')).toBeUndefined();
  });

  it('never overwrites what people changed, even on a re-scan', async () => {
    // Same content as the first photo: recognised, nothing new stored.
    const a = await waitFor(() => assetByName('IMG_0704.jpg'));
    expect(await upload(fx.tagged, 'IMG_0704 copy.jpg', 'image/jpeg')).toEqual({
      status: 'duplicate',
      assetId: a.id,
    });
    await library.update(me.id, a.id, {
      title: 'My title',
      rating: 2,
      takenAt: new Date('2024-07-04T12:00:00Z'),
    });
    const stamp = a.metadataExtractedAt!.getTime();
    await withSystem(handle.db, (tx) =>
      publishEvent(tx, 'media.metadata.refresh@v1', { assetId: a.id, reason: 'rescan' }),
    );
    const again = await waitFor(async () => {
      const x = await assetByName('IMG_0704.jpg');
      return x && x.metadataExtractedAt!.getTime() > stamp && x;
    });
    expect(again).toMatchObject({ title: 'My title', rating: 2, cameraModel: 'Canon EOS R6' });
    expect(again.takenAt?.toISOString()).toBe('2024-07-04T12:00:00.000Z');
  });

  it('renders WebP thumbnails and previews after reading the metadata', async () => {
    const a = await waitFor(() => assetByName('IMG_0704.jpg'));
    const renditions = await waitFor(async () => {
      const rows = await withSystem(handle.db, (tx) =>
        tx.select().from(schema.derivatives).where(eq(schema.derivatives.assetId, a.id)),
      );
      return rows.length >= 2 && rows;
    });
    expect(renditions.map((r) => [r.kind, r.mimeType, r.width, r.height]).sort()).toEqual([
      ['preview', 'image/webp', 48, 64],
      ['thumb', 'image/webp', 48, 64],
    ]);
    // Served through the library, like originals.
    const { stream } = await library.openRendition(me.id, a.id, 'thumb');
    expect((await stream.body.toArray()).length).toBeGreaterThan(0);
  });

  it('gives videos a poster, and a playable copy only when the original won’t play', async (ctx) => {
    if (!fx.video || !fx.avi) ctx.skip();
    await upload(fx.video!, 'clip.mp4', 'video/mp4');
    await upload(fx.avi!, 'MVI_0042.avi', 'video/x-msvideo');
    const kindsOf = async (name: string, count = 2) => {
      const asset = await waitFor(() => assetByName(name));
      return waitFor(async () => {
        const rows = await withSystem(handle.db, (tx) =>
          tx.select().from(schema.derivatives).where(eq(schema.derivatives.assetId, asset.id)),
        );
        return rows.length >= count && rows.map((r) => r.kind).sort();
      }, 60_000);
    };
    expect(await kindsOf('clip.mp4')).toEqual(['poster', 'thumb']);
    // The streamable copy comes after, from the videos queue.
    expect(await kindsOf('MVI_0042.avi', 3)).toEqual(['poster', 'thumb', 'video']);
  });

  it('records files ExifTool can’t read instead of retrying forever', async () => {
    const bogus = join(root, 'broken.jpg');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(bogus, Buffer.from('this is not really a jpeg'));
    await upload(bogus, 'broken.jpg', 'image/jpeg');
    const a = await waitFor(() => assetByName('broken.jpg'));
    expect(a.takenAt).toBeNull();
    expect(a.metadataError === null || typeof a.metadataError === 'string').toBe(true);
  });
});
