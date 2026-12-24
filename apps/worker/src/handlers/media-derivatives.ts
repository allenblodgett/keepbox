import { placeOriginal } from './original.ts';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema, withSystem, type Database } from '@keepbox/db';
import type { StoragePools } from '@keepbox/files';
import {
  RECIPES,
  RenderError,
  type Renderer,
  facesActive,
  fingerprint,
  type Rendition,
  type RenditionKind,
  scratchName,
} from '@keepbox/media';
import { defineHandler, publishEvent } from '@keepbox/queue';
import { newBlobKey, type PutResult } from '@keepbox/storage';
import { and, eq, ne, notInArray } from 'drizzle-orm';

interface Stored {
  rendition: Rendition;
  stored: PutResult;
}

type Prepared =
  | { status: 'gone' }
  | { status: 'current'; video: boolean }
  | { status: 'failed'; error: string }
  | { status: 'rendered'; pool: string; items: Stored[]; fingerprint: bigint | null };

/** Which renditions an asset should have. A video's playable copy is optional (only when needed). */
const EXPECTED: Record<'photo' | 'video', RenditionKind[]> = {
  photo: ['thumb', 'preview'],
  video: ['poster', 'thumb'],
};

/**
 * Renders thumbnails, previews, posters and playable video (CLOUD-24), on
 * the `previews` queue so slow video work never delays anything else.
 *
 * - `prepare` (no transaction): copies the original to scratch space,
 *   renders, and writes each rendition to the asset's storage pool.
 * - `handle` (transaction): records the blobs and swaps the renditions in.
 *   If the transaction fails, the written objects have no ledger row and
 *   garbage collection's orphan sweep removes them.
 * - Files nothing can decode are recorded (`derivatives_error`), not retried
 *   forever; storage and process failures retry with backoff.
 */
export function mediaDerivativeHandlers(deps: {
  db: Database;
  pools: StoragePools;
  renderer: Renderer;
  scratchDir?: string;
}) {
  const scratchRoot = deps.scratchDir ?? join(tmpdir(), 'cloud-media');

  return [
    defineHandler({
      name: 'media.render-derivatives',
      event: 'media.derivatives.requested@v1',
      async prepare({ event, log }): Promise<Prepared> {
        const { assetId, force } = event.payload;
        const loaded = await withSystem(deps.db, async (tx) => {
          const [asset] = await tx
            .select()
            .from(schema.assets)
            .where(eq(schema.assets.id, assetId));
          const existing = asset
            ? await tx
                .select()
                .from(schema.derivatives)
                .where(eq(schema.derivatives.assetId, assetId))
            : [];
          return { asset, existing };
        });
        const { asset, existing } = loaded;
        if (!asset) return { status: 'gone' };
        const current = EXPECTED[asset.kind].every((kind) =>
          existing.some((d) => d.kind === kind && d.recipe === RECIPES[kind].version),
        );
        if (current && !force) return { status: 'current', video: asset.kind === 'video' };

        await mkdir(scratchRoot, { recursive: true });
        const work = await mkdtemp(join(scratchRoot, `${asset.id}-`));
        try {
          // The uploader's extension only when it's a real media one (never `.m3u8`…).
          const original = join(work, scratchName(asset.originalName, asset.kind));
          await placeOriginal(deps.pools, asset.storagePool, asset.blobKey, original);

          let renditions: Rendition[];
          try {
            renditions =
              asset.kind === 'video'
                ? (await deps.renderer.renderVideo(original, work, { playable: false })).renditions
                : await deps.renderer.renderPhoto(original, work, {
                    name: asset.originalName ?? original,
                    orientation: asset.orientation,
                  });
          } catch (err) {
            if (
              !(err instanceof RenderError) &&
              !/unsupported image format|Input file|corrupt/i.test(String(err))
            ) {
              throw err; // could be transient (disk, process): retry
            }
            const message = String((err as Error).message ?? err).slice(0, 500);
            log.warn({ assetId, err: message }, 'could not render previews');
            return { status: 'failed', error: message };
          }

          // Renditions live in the same pool as their original.
          const pool = asset.storagePool;
          const target = await deps.pools.store(pool);
          const items: Stored[] = [];
          for (const rendition of renditions) {
            const stored = await target.put(newBlobKey(), createReadStream(rendition.path), {
              contentType: rendition.mimeType,
            });
            items.push({ rendition, stored });
          }
          // The near-duplicate fingerprint, from the thumbnail just made (CLOUD-26).
          const thumb = renditions.find((r) => r.kind === 'thumb');
          const print = thumb ? await fingerprint(thumb.path).catch(() => null) : null;
          return { status: 'rendered', pool, items, fingerprint: print };
        } finally {
          await rm(work, { recursive: true, force: true });
        }
      },

      async handle({ tx, event, prepared, log }) {
        const { assetId } = event.payload;
        if (prepared.status === 'gone') return;
        if (prepared.status === 'current') {
          // Stills are fine; the streamable copy may still be missing or outdated
          // (the videos job skips it if not).
          if (prepared.video)
            await publishEvent(tx, 'media.video.requested@v1', { assetId, force: false });
          return;
        }
        const [asset] = await tx
          .select({ id: schema.assets.id })
          .from(schema.assets)
          .where(eq(schema.assets.id, assetId));
        if (!asset) return; // deleted while rendering: the new objects are orphans GC will sweep
        if (prepared.status === 'failed') {
          await tx
            .update(schema.assets)
            .set({ derivativesAt: new Date(), derivativesError: prepared.error })
            .where(eq(schema.assets.id, assetId));
          return;
        }
        for (const { rendition, stored } of prepared.items) {
          await tx.insert(schema.blobs).values({
            key: stored.key,
            storagePool: prepared.pool,
            sizeBytes: stored.size,
            sha256: stored.sha256,
            contentType: rendition.mimeType,
          });
          const values = {
            recipe: rendition.recipe,
            storagePool: prepared.pool,
            blobKey: stored.key,
            mimeType: rendition.mimeType,
            width: rendition.width,
            height: rendition.height,
            sizeBytes: stored.size,
            sha256: stored.sha256,
            createdAt: new Date(),
          };
          // The previous rendition's blob becomes unreferenced; GC reclaims it.
          await tx
            .insert(schema.derivatives)
            .values({ assetId, kind: rendition.kind, ...values })
            .onConflictDoUpdate({
              target: [schema.derivatives.assetId, schema.derivatives.kind],
              set: values,
            });
        }
        // Stills no longer made (the streamable copy is the video job's to keep or drop).
        await tx.delete(schema.derivatives).where(
          and(
            eq(schema.derivatives.assetId, assetId),
            ne(schema.derivatives.kind, 'video'),
            notInArray(
              schema.derivatives.kind,
              prepared.items.map((i) => i.rendition.kind),
            ),
          ),
        );
        await tx
          .update(schema.assets)
          .set({
            derivativesAt: new Date(),
            derivativesError: null,
            ...(prepared.fingerprint !== null && { fingerprint: prepared.fingerprint }),
          })
          .where(eq(schema.assets.id, assetId));
        // Faces are looked for in the preview, so only once it exists (CLOUD-44).
        const [space] = await tx
          .select({
            spaceId: schema.assets.spaceId,
            facesAt: schema.assets.facesAt,
            kind: schema.assets.kind,
          })
          .from(schema.assets)
          .where(eq(schema.assets.id, assetId));
        // A video's streamable copy next, on its own queue.
        if (space?.kind === 'video') {
          await publishEvent(tx, 'media.video.requested@v1', {
            assetId,
            force: event.payload.force,
          });
        }
        if (space && !space.facesAt && (await facesActive(tx, space.spaceId))) {
          await publishEvent(tx, 'media.faces.requested@v1', { assetId });
        }
        log.info(
          { assetId, kinds: prepared.items.map((i) => i.rendition.kind) },
          'previews rendered',
        );
      },
    }),
  ] as const;
}

type PreparedVideo =
  | { status: 'skip' }
  | { status: 'failed'; error: string }
  | { status: 'rendered'; pool: string; item: Stored | null };

/**
 * A video's streamable copy (CLOUD-24), on the `videos` queue: one transcode at
 * a time, minutes each, so it never takes a slot photo previews need. Asked for
 * by the previews job once the poster and thumbnail exist. When the original
 * streams as it is, any old copy is dropped.
 */
export function mediaVideoHandlers(deps: {
  db: Database;
  pools: StoragePools;
  renderer: Renderer;
  scratchDir?: string;
}) {
  const scratchRoot = deps.scratchDir ?? join(tmpdir(), 'cloud-media');
  return [
    defineHandler({
      name: 'media.render-video',
      event: 'media.video.requested@v1',
      async prepare({ event, log }): Promise<PreparedVideo> {
        const { assetId, force } = event.payload;
        const found = await withSystem(deps.db, async (tx) => {
          const [asset] = await tx
            .select()
            .from(schema.assets)
            .where(eq(schema.assets.id, assetId));
          const [copy] = asset
            ? await tx
                .select({ recipe: schema.derivatives.recipe })
                .from(schema.derivatives)
                .where(
                  and(
                    eq(schema.derivatives.assetId, assetId),
                    eq(schema.derivatives.kind, 'video'),
                  ),
                )
            : [];
          return { asset, copy };
        });
        const { asset, copy } = found;
        if (!asset || asset.kind !== 'video' || asset.trashedAt) return { status: 'skip' };
        if (copy?.recipe === RECIPES.video.version && !force) return { status: 'skip' };

        await mkdir(scratchRoot, { recursive: true });
        const work = await mkdtemp(join(scratchRoot, `${asset.id}-video-`));
        try {
          const original = join(work, scratchName(asset.originalName, 'video'));
          await placeOriginal(deps.pools, asset.storagePool, asset.blobKey, original);
          let rendition: Rendition | null;
          try {
            rendition = await deps.renderer.renderPlayable(original, work);
          } catch (err) {
            if (
              !(err instanceof RenderError) &&
              !/Input file|corrupt|Invalid data/i.test(String(err))
            ) {
              throw err; // could be transient (disk, process): retry
            }
            const message = String((err as Error).message ?? err).slice(0, 500);
            log.warn({ assetId, err: message }, 'could not make a streamable copy');
            return { status: 'failed', error: message };
          }
          if (!rendition) return { status: 'rendered', pool: asset.storagePool, item: null };
          const target = await deps.pools.store(asset.storagePool);
          const stored = await target.put(newBlobKey(), createReadStream(rendition.path), {
            contentType: rendition.mimeType,
          });
          return { status: 'rendered', pool: asset.storagePool, item: { rendition, stored } };
        } finally {
          await rm(work, { recursive: true, force: true });
        }
      },

      async handle({ tx, event, prepared, log }) {
        const { assetId } = event.payload;
        if (prepared.status !== 'rendered') return; // a failure leaves the original to play
        const [asset] = await tx
          .select({ id: schema.assets.id })
          .from(schema.assets)
          .where(eq(schema.assets.id, assetId));
        if (!asset) return; // deleted meanwhile: GC sweeps the new object
        const which = and(
          eq(schema.derivatives.assetId, assetId),
          eq(schema.derivatives.kind, 'video'),
        );
        if (!prepared.item) {
          await tx.delete(schema.derivatives).where(which);
          return;
        }
        const { rendition, stored } = prepared.item;
        await tx.insert(schema.blobs).values({
          key: stored.key,
          storagePool: prepared.pool,
          sizeBytes: stored.size,
          sha256: stored.sha256,
          contentType: rendition.mimeType,
        });
        const values = {
          recipe: rendition.recipe,
          storagePool: prepared.pool,
          blobKey: stored.key,
          mimeType: rendition.mimeType,
          width: rendition.width,
          height: rendition.height,
          sizeBytes: stored.size,
          sha256: stored.sha256,
          createdAt: new Date(),
        };
        await tx
          .insert(schema.derivatives)
          .values({ assetId, kind: 'video', ...values })
          .onConflictDoUpdate({
            target: [schema.derivatives.assetId, schema.derivatives.kind],
            set: values,
          });
        log.info({ assetId, height: rendition.height }, 'streamable video made');
      },
    }),
  ] as const;
}
