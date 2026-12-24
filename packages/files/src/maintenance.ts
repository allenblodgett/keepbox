import { schema, withSystem, type Database } from '@keepbox/db';
import type { BlobStore } from '@keepbox/storage';
import { StoragePools } from './pools.ts';
import { and, eq, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import { expireUploadSessions } from './uploads.ts';
import { SyncFeed } from './sync.ts';

/**
 * Retention and reclamation (CLOUD-20), run by the worker's maintenance queue.
 * Everything is ordered so a crash at any point loses no referenced data:
 * metadata goes first, and blobs go last, only once nothing references them.
 */

export interface RetentionPolicy {
  /** Trashed items are permanently deleted after this many days. */
  trashDays: number;
  /** Older versions beyond the newest `keepVersions` are pruned once older than `versionDays`. */
  keepVersions: number;
  versionDays: number;
  /** Unreferenced blobs are kept this long before reclaiming (covers in-flight uploads). */
  blobGraceHours: number;
}

export const defaultRetention: RetentionPolicy = {
  trashDays: 30,
  keepVersions: 50,
  versionDays: 30,
  blobGraceHours: 24,
};

const DAY = 24 * 60 * 60 * 1000;

/** Permanently deletes items that have been in the trash longer than the policy allows. */
export async function purgeExpiredTrash(db: Database, policy = defaultRetention, now = new Date()) {
  return withSystem(db, async (tx) => {
    const removed = await tx
      .delete(schema.nodes)
      .where(
        and(
          sql`${schema.nodes.trashRootId} = ${schema.nodes.id}`,
          isNotNull(schema.nodes.trashedAt),
          lt(schema.nodes.trashedAt, new Date(now.getTime() - policy.trashDays * DAY)),
        ),
      )
      .returning({ id: schema.nodes.id });
    return removed.length;
  });
}

/**
 * Empties the photo library's trash (CLOUD-22) on the same schedule as the
 * file trash. The originals are reclaimed by garbage collection afterwards,
 * once no file version uses them either.
 */
export async function purgeTrashedAssets(
  db: Database,
  policy = defaultRetention,
  now = new Date(),
) {
  return withSystem(db, async (tx) => {
    const removed = await tx
      .delete(schema.assets)
      .where(
        and(
          isNotNull(schema.assets.trashedAt),
          lt(schema.assets.trashedAt, new Date(now.getTime() - policy.trashDays * DAY)),
        ),
      )
      .returning({ id: schema.assets.id });
    return removed.length;
  });
}

/**
 * Prunes old versions: keeps each file's current version, its newest
 * `keepVersions`, and anything younger than `versionDays`.
 */
export async function pruneVersions(db: Database, policy = defaultRetention, now = new Date()) {
  return withSystem(db, async (tx) => {
    const cutoff = new Date(now.getTime() - policy.versionDays * DAY);
    const rows = await tx.execute<{ id: string }>(sql`
      delete from files.versions v
      using (
        select v2.id,
               row_number() over (partition by v2.node_id order by v2.version_number desc) as newest_rank
        from files.versions v2
      ) ranked, files.nodes n
      where v.id = ranked.id and n.id = v.node_id
        and ranked.newest_rank > ${policy.keepVersions}
        and v.created_at < ${cutoff.toISOString()}::timestamptz
        and v.id <> n.current_version_id
      returning v.id`);
    return rows.length;
  });
}

/** Only objects named exactly like ours are ever swept (see newBlobKey). */
const OUR_KEY =
  /^blobs\/[0-9a-f]{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Reclaims storage in every pool. It removes ledger rows that no version or
 * asset references (older than the grace period) together with their objects,
 * and storage objects with no ledger row at all (left by a crash mid-upload).
 * The orphan sweep only touches keys in Keepbox's own format, so a bucket that
 * also holds other data is never harmed. A pool that can't be reached is
 * skipped and retried on the next run.
 */
export async function collectGarbage(
  db: Database,
  storage: StoragePools | BlobStore,
  policy = defaultRetention,
  now = new Date(),
) {
  const pools = storage instanceof StoragePools ? storage : new StoragePools(db, storage);
  const cutoff = new Date(now.getTime() - policy.blobGraceHours * 60 * 60 * 1000);
  let reclaimed = 0;

  const candidates = await withSystem(db, (tx) =>
    tx.execute<{ key: string; storage_pool: string }>(sql`
      select b.key, b.storage_pool from storage.blobs b
      where b.created_at < ${cutoff.toISOString()}::timestamptz
        and not exists (select 1 from files.versions v where v.blob_key = b.key)
        and not exists (select 1 from media.assets a where a.blob_key = b.key)
        -- XMP sidecars attached to library items (CLOUD-23) are kept too.
        and not exists (select 1 from media.assets a where a.sidecar_blob_key = b.key)
        and not exists (select 1 from media.derivatives d where d.blob_key = b.key)
      limit 1000`),
  );
  for (const { key, storage_pool: pool } of candidates) {
    const blobs = await pools.store(pool).catch(() => null);
    if (!blobs) continue;
    // The foreign keys make this safe against a concurrent reference: if
    // anything started using the blob, the ledger delete fails and the
    // object stays. If the object delete fails, the orphan sweep finds it later.
    const deleted = await withSystem(db, (tx) =>
      tx.delete(schema.blobs).where(eq(schema.blobs.key, key)).returning({ key: schema.blobs.key }),
    ).catch(() => []);
    if (deleted.length) {
      await blobs.delete(key).catch(() => {});
      reclaimed++;
    }
  }

  // Orphaned objects: stored, but the transaction that would record them never committed.
  for (const pool of await pools.ids()) {
    const blobs = await pools.store(pool).catch(() => null);
    if (!blobs) continue;
    try {
      reclaimed += await sweepOrphans(db, blobs, cutoff);
    } catch {
      // Unreachable or misconfigured pool: try again next run.
    }
  }
  return reclaimed;
}

async function sweepOrphans(db: Database, blobs: BlobStore, cutoff: Date) {
  let reclaimed = 0;
  const batch: { key: string; lastModified: Date }[] = [];
  for await (const obj of blobs.list('blobs/')) {
    if (obj.lastModified < cutoff && OUR_KEY.test(obj.key)) batch.push(obj);
    if (batch.length >= 500) break;
  }
  if (!batch.length) return 0;
  // A key recorded in any pool counts as known, so two pools that share a
  // bucket never delete each other's objects.
  const known = await withSystem(db, (tx) =>
    tx
      .select({ key: schema.blobs.key })
      .from(schema.blobs)
      .where(
        inArray(
          schema.blobs.key,
          batch.map((b) => b.key),
        ),
      ),
  );
  const knownKeys = new Set(known.map((k) => k.key));
  for (const obj of batch) {
    if (!knownKeys.has(obj.key)) {
      await blobs.delete(obj.key);
      reclaimed++;
    }
  }
  return reclaimed;
}

export async function runFilesMaintenance(
  db: Database,
  storage: StoragePools | BlobStore,
  policy = defaultRetention,
) {
  const pools = storage instanceof StoragePools ? storage : new StoragePools(db, storage);
  const expiredUploads = await expireUploadSessions(db, pools);
  const purged = await purgeExpiredTrash(db, policy);
  const purgedAssets = await purgeTrashedAssets(db, policy);
  const pruned = await pruneVersions(db, policy);
  const reclaimed = await collectGarbage(db, pools, policy);
  // Sync clients more than 30 days behind list their tree again (ADR-0042).
  const journal = await new SyncFeed(db).prune(30);
  return { expiredUploads, purged, purgedAssets, pruned, reclaimed, journal };
}
