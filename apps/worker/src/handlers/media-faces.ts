import { placeOriginal } from './original.ts';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema, withSystem, type Database } from '@keepbox/db';
import type { StoragePools } from '@keepbox/files';
import { applyRegroup, facesActive, type DetectedFace, type FaceAnalyzer } from '@keepbox/media';
import { defineHandler, publishEvent } from '@keepbox/queue';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';

type Prepared =
  | { status: 'skip' }
  | { status: 'failed'; error: string }
  | { status: 'found'; faces: DetectedFace[] };

/** Assets queued per scan event (the rest are queued by a follow-up event). */
const SCAN_BATCH = 500;

/**
 * Face recognition (CLOUD-44), on its own single-file `faces` queue:
 *
 * - `media.find-faces`: after an item's previews exist, finds the faces in
 *   its preview (posters for videos) and records them. Only when face
 *   recognition is on for the installation AND the library.
 * - `media.regroup-people`: groups the library's faces into people.
 *   Queued after each picture; runs skip when nothing is new since the last.
 * - `media.scan-faces`: a library just switched it on: queue every item.
 */
export function mediaFaceHandlers(deps: {
  db: Database;
  pools: StoragePools;
  faces?: FaceAnalyzer | undefined;
  scratchDir?: string;
}) {
  const scratchRoot = deps.scratchDir ?? join(tmpdir(), 'cloud-faces');

  return [
    defineHandler({
      name: 'media.find-faces',
      event: 'media.faces.requested@v1',
      async prepare({ event, log }): Promise<Prepared> {
        const { assetId } = event.payload;
        const found = await withSystem(deps.db, async (tx) => {
          const [asset] = await tx
            .select()
            .from(schema.assets)
            .where(eq(schema.assets.id, assetId));
          if (!asset || asset.trashedAt || !(await facesActive(tx, asset.spaceId))) return null;
          // Already looked at (an item can be queued twice: by a scan and after its previews).
          if (asset.facesAt && asset.facesAt.getTime() > 0) return null;
          const [d] = await tx
            .select()
            .from(schema.derivatives)
            .where(
              and(
                eq(schema.derivatives.assetId, assetId),
                inArray(schema.derivatives.kind, asset.kind === 'video' ? ['poster'] : ['preview']),
              ),
            );
          return d ?? null;
        });
        if (!found) return { status: 'skip' };
        if (!deps.faces?.available()) {
          log.warn({ assetId }, 'face models missing: run "pnpm models:fetch"');
          return { status: 'failed', error: 'Face models are not installed' };
        }
        await mkdir(scratchRoot, { recursive: true });
        const work = await mkdtemp(join(scratchRoot, `${assetId}-`));
        try {
          const file = join(work, 'preview');
          await placeOriginal(deps.pools, found.storagePool, found.blobKey, file);
          try {
            return { status: 'found', faces: await deps.faces.analyze(file) };
          } catch (err) {
            const message = String((err as Error).message ?? err).slice(0, 500);
            log.warn({ assetId, err: message }, 'could not look for faces');
            return { status: 'failed', error: message };
          }
        } finally {
          await rm(work, { recursive: true, force: true });
        }
      },

      async handle({ tx, event, prepared, log }) {
        const { assetId } = event.payload;
        if (prepared.status === 'skip') return;
        const [asset] = await tx.select().from(schema.assets).where(eq(schema.assets.id, assetId));
        if (!asset || !(await facesActive(tx, asset.spaceId))) return;
        if (asset.facesAt && asset.facesAt.getTime() > 0) return; // done meanwhile
        if (prepared.status === 'failed') {
          await tx
            .update(schema.assets)
            .set({ facesAt: new Date(), facesError: prepared.error })
            .where(eq(schema.assets.id, assetId));
          return;
        }
        // Looking again replaces what was found, except faces people have confirmed.
        await tx
          .delete(schema.faces)
          .where(and(eq(schema.faces.assetId, assetId), eq(schema.faces.locked, false)));
        if (prepared.faces.length) {
          await tx.insert(schema.faces).values(
            prepared.faces.map((f) => ({
              assetId,
              spaceId: asset.spaceId,
              boxX: f.box.x,
              boxY: f.box.y,
              boxW: f.box.w,
              boxH: f.box.h,
              landmarks: f.landmarks,
              score: f.score,
              embedding: Array.from(f.embedding),
            })),
          );
        }
        await tx
          .update(schema.assets)
          .set({ facesAt: new Date(), facesError: null })
          .where(eq(schema.assets.id, assetId));
        if (prepared.faces.length) {
          await publishEvent(tx, 'media.people.regroup@v1', { spaceId: asset.spaceId });
        }
        log.info({ assetId, faces: prepared.faces.length }, 'faces found');
      },
    }),

    defineHandler({
      name: 'media.regroup-people',
      event: 'media.people.regroup@v1',
      async handle({ tx, event, log }) {
        const { spaceId } = event.payload;
        if (!(await facesActive(tx, spaceId))) return;
        // Debounce: a burst of uploads queues many of these; one run covers them all.
        const [settings] = await tx
          .select({ at: schema.librarySettings.regroupedAt })
          .from(schema.librarySettings)
          .where(eq(schema.librarySettings.spaceId, spaceId));
        if (settings?.at && settings.at.getTime() >= Date.parse(event.occurredAt)) return;
        // One regroup per library at a time.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext('faces-regroup:' || ${spaceId}))`,
        );
        const result = await applyRegroup(tx, spaceId);
        log.info({ spaceId, ...result }, 'people regrouped');
      },
    }),

    defineHandler({
      name: 'media.scan-faces',
      event: 'media.faces.scan@v1',
      async handle({ tx, event }) {
        const { spaceId } = event.payload;
        if (!(await facesActive(tx, spaceId))) return;
        const rows = await tx
          .select({ id: schema.assets.id })
          .from(schema.assets)
          .where(
            and(
              eq(schema.assets.spaceId, spaceId),
              isNull(schema.assets.facesAt),
              isNull(schema.assets.trashedAt),
              sql`exists (select 1 from media.derivatives d where d.asset_id = ${schema.assets.id})`,
            ),
          )
          .orderBy(sql`${schema.assets.sortAt} desc`)
          .limit(SCAN_BATCH + 1);
        for (const r of rows.slice(0, SCAN_BATCH)) {
          await publishEvent(tx, 'media.faces.requested@v1', { assetId: r.id });
        }
        // Mark them as queued (the epoch: not yet done, and the follow-up batch skips them).
        if (rows.length) {
          await tx
            .update(schema.assets)
            .set({ facesAt: new Date(0) })
            .where(
              inArray(
                schema.assets.id,
                rows.slice(0, SCAN_BATCH).map((r) => r.id),
              ),
            );
        }
        if (rows.length > SCAN_BATCH) await publishEvent(tx, 'media.faces.scan@v1', { spaceId });
      },
    }),
  ] as const;
}
