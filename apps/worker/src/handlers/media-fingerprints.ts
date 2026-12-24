import { schema, withSystem, type Database } from '@keepbox/db';
import type { StoragePools } from '@keepbox/files';
import { fingerprint } from '@keepbox/media';
import { defineHandler, publishEvent } from '@keepbox/queue';
import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';

const SCAN_BATCH = 500;

/**
 * Near-duplicate fingerprints for items rendered before CLOUD-26 (new items
 * get theirs while their previews are made). On the `previews` queue.
 */
export function mediaFingerprintHandlers(deps: { db: Database; pools: StoragePools }) {
  return [
    defineHandler({
      name: 'media.fingerprint',
      event: 'media.fingerprint.requested@v1',
      async prepare({ event }) {
        const thumb = await withSystem(deps.db, async (tx) => {
          const [d] = await tx
            .select()
            .from(schema.derivatives)
            .where(
              and(
                eq(schema.derivatives.assetId, event.payload.assetId),
                eq(schema.derivatives.kind, 'thumb'),
              ),
            );
          return d ?? null;
        });
        if (!thumb) return null;
        const store = await deps.pools.store(thumb.storagePool);
        const { body } = await store.get(thumb.blobKey);
        const chunks: Buffer[] = [];
        for await (const c of body) chunks.push(c as Buffer);
        return fingerprint(Buffer.concat(chunks)).catch(() => null);
      },
      async handle({ tx, event, prepared }) {
        if (prepared === null) return;
        await tx
          .update(schema.assets)
          .set({ fingerprint: prepared })
          .where(eq(schema.assets.id, event.payload.assetId));
      },
    }),

    defineHandler({
      name: 'media.fingerprints-scan',
      event: 'media.fingerprints.scan@v1',
      async handle({ tx, event }) {
        const { spaceId, after } = event.payload;
        const rows = await tx
          .select({ id: schema.assets.id })
          .from(schema.assets)
          .where(
            and(
              eq(schema.assets.spaceId, spaceId),
              isNull(schema.assets.fingerprint),
              isNull(schema.assets.trashedAt),
              sql`exists (select 1 from media.derivatives d where d.asset_id = ${schema.assets.id} and d.kind = 'thumb')`,
              ...(after ? [gt(schema.assets.id, after)] : []),
            ),
          )
          .orderBy(asc(schema.assets.id))
          .limit(SCAN_BATCH);
        for (const r of rows)
          await publishEvent(tx, 'media.fingerprint.requested@v1', { assetId: r.id });
        if (rows.length === SCAN_BATCH) {
          await publishEvent(tx, 'media.fingerprints.scan@v1', { spaceId, after: rows.at(-1)!.id });
        }
      },
    }),
  ] as const;
}
