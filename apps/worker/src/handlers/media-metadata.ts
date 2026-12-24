import { placeOriginal } from './original.ts';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema, withSystem, type Database, type Tx } from '@keepbox/db';
import type { StoragePools } from '@keepbox/files';
import { mergeSidecar, type ExtractedMetadata, type MetadataReader } from '@keepbox/media';
import { defineHandler, publishEvent, type PrepareContext } from '@keepbox/queue';
import { and, eq, sql } from 'drizzle-orm';

interface Prepared {
  metadata: ExtractedMetadata | null;
  error: string | null;
  sidecar: boolean;
}

const extOf = (name: string | null) =>
  name?.toLowerCase().match(/\.([a-z0-9]{1,8})$/)?.[1] ?? 'bin';

/**
 * Metadata extraction (CLOUD-23). Slow work (copying the original out of
 * storage and running ExifTool) happens in `prepare`, outside any database
 * transaction; `handle` only writes the results.
 *
 * Rules:
 * - Originals are only ever read, never modified.
 * - Extracted fields (date, camera, GPS, size…) belong to ingestion and are
 *   refreshed freely, except a capture date the user corrected by hand.
 * - Descriptive fields (title, description, rating, tags) belong to people:
 *   embedded values only fill them while they're still empty.
 * - An XMP sidecar uploaded with the photo (same name, .xmp) overrides the
 *   file's own descriptive metadata, as Lightroom and darktable expect.
 */
export function mediaMetadataHandlers(deps: {
  db: Database;
  pools: StoragePools;
  reader: MetadataReader;
  scratchDir?: string;
}) {
  const scratch = deps.scratchDir ?? join(tmpdir(), 'cloud-media');

  async function prepare(
    assetId: string,
    { log }: PrepareContext<never>,
  ): Promise<Prepared | null> {
    const found = await withSystem(deps.db, async (tx) => {
      const [asset] = await tx.select().from(schema.assets).where(eq(schema.assets.id, assetId));
      if (!asset) return null;
      // An XMP sidecar uploaded with the photo (same name, .xmp).
      const sidecar = asset.sidecarBlobKey
        ? (
            await tx
              .select({ blob_key: schema.blobs.key, storage_pool: schema.blobs.storagePool })
              .from(schema.blobs)
              .where(eq(schema.blobs.key, asset.sidecarBlobKey))
          )[0]
        : undefined;
      return { asset, sidecar };
    });
    if (!found) return null;
    const { asset, sidecar } = found;

    await mkdir(scratch, { recursive: true });
    const original = join(scratch, `${asset.id}.${extOf(asset.originalName)}`);
    const xmp = join(scratch, `${asset.id}.xmp`);
    try {
      await placeOriginal(deps.pools, asset.storagePool, asset.blobKey, original);
      if (sidecar) await placeOriginal(deps.pools, sidecar.storage_pool, sidecar.blob_key, xmp);
      try {
        let metadata = await deps.reader.read(original);
        if (sidecar) metadata = mergeSidecar(metadata, await deps.reader.read(xmp));
        return { metadata, error: null, sidecar: !!sidecar };
      } catch (err) {
        // A file ExifTool can't make sense of won't improve on retry: record it and move on.
        const message = String((err as Error).message ?? err).slice(0, 500);
        log.warn({ assetId, err: message }, 'could not read metadata');
        return { metadata: null, error: message, sidecar: false };
      }
    } finally {
      await rm(original, { force: true });
      await rm(xmp, { force: true });
    }
  }

  async function apply(tx: Tx, assetId: string, prepared: Prepared | null) {
    if (!prepared) return; // the asset was deleted meanwhile
    const [asset] = await tx.select().from(schema.assets).where(eq(schema.assets.id, assetId));
    if (!asset) return;
    const m = prepared.metadata;
    // The first read of an asset is followed by rendering its previews, which
    // needs the orientation (and runs on its own, slower queue).
    const firstRead = asset.metadataExtractedAt === null;
    const requestPreviews = () =>
      firstRead
        ? publishEvent(tx, 'media.derivatives.requested@v1', { assetId, force: false })
        : undefined;
    if (!m) {
      await tx
        .update(schema.assets)
        .set({ metadataError: prepared.error, metadataExtractedAt: new Date() })
        .where(eq(schema.assets.id, assetId));
      await requestPreviews();
      return;
    }
    const previous = (asset.metadata ?? {}) as { extractedTakenAt?: string | null };
    // A capture date someone corrected by hand stays theirs.
    const userCorrectedDate =
      asset.metadataExtractedAt !== null &&
      (asset.takenAt?.toISOString() ?? null) !== (previous.extractedTakenAt ?? null);
    const genericType = !/^(image|video)\//.test(asset.mimeType);

    await tx
      .update(schema.assets)
      .set({
        ...(m.mimeType &&
          (genericType || m.mimeType !== asset.mimeType) && { mimeType: m.mimeType }),
        ...(m.kind && { kind: m.kind }),
        ...(!userCorrectedDate && { takenAt: m.takenAt, takenTz: m.takenTz }),
        width: m.width,
        height: m.height,
        orientation: m.orientation,
        durationMs: m.durationMs,
        cameraMake: m.cameraMake,
        cameraModel: m.cameraModel,
        lensModel: m.lensModel,
        iso: m.iso,
        fNumber: m.fNumber,
        exposureTime: m.exposureTime,
        focalLength: m.focalLength,
        latitude: m.latitude,
        longitude: m.longitude,
        altitude: m.altitude,
        city: m.city,
        country: m.country,
        colorProfile: m.colorProfile,
        metadata: { ...m.extra, extractedTakenAt: m.takenAt?.toISOString() ?? null },
        metadataExtractedAt: new Date(),
        metadataError: null,
        // People's fields: only filled while empty.
        ...(asset.title === null && m.title && { title: m.title.slice(0, 200) }),
        ...(asset.description === null &&
          m.description && { description: m.description.slice(0, 5000) }),
        ...(asset.rating === 0 && m.rating && { rating: m.rating }),
        updatedAt: new Date(),
      })
      .where(eq(schema.assets.id, assetId));
    await requestPreviews();

    if (m.keywords.length) {
      const [{ n } = { n: 0 }] = await tx.execute<{ n: number }>(
        sql`select count(*)::int as n from media.asset_tags where asset_id = ${assetId}::uuid`,
      );
      if (n === 0) {
        for (const name of m.keywords) {
          await tx
            .insert(schema.tags)
            .values({ spaceId: asset.spaceId, name })
            .onConflictDoNothing();
          const [tag] = await tx
            .select({ id: schema.tags.id })
            .from(schema.tags)
            .where(
              and(
                eq(schema.tags.spaceId, asset.spaceId),
                sql`lower(${schema.tags.name}) = lower(${name})`,
              ),
            );
          if (tag)
            await tx
              .insert(schema.assetTags)
              .values({ assetId, tagId: tag.id })
              .onConflictDoNothing();
        }
      }
    }
  }

  const onCreated = defineHandler({
    name: 'media.extract-metadata',
    event: 'media.asset.created@v1',
    prepare: (ctx) => prepare(ctx.event.payload.assetId, ctx as PrepareContext<never>),
    async handle({ tx, event, prepared, log }) {
      await apply(tx, event.payload.assetId, prepared);
      log.info(
        { assetId: event.payload.assetId, sidecar: prepared?.sidecar ?? false },
        'metadata extracted',
      );
    },
  });

  const onRefresh = defineHandler({
    name: 'media.refresh-metadata',
    event: 'media.metadata.refresh@v1',
    prepare: (ctx) => prepare(ctx.event.payload.assetId, ctx as PrepareContext<never>),
    async handle({ tx, event, prepared, log }) {
      await apply(tx, event.payload.assetId, prepared);
      log.info(
        { assetId: event.payload.assetId, reason: event.payload.reason },
        'metadata refreshed',
      );
    },
  });

  return [onCreated, onRefresh] as const;
}
