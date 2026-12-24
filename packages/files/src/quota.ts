import { elevated, type Tx } from '@keepbox/db';
import { sql } from 'drizzle-orm';
import { Readable } from 'node:stream';

/** Not enough storage left in the space. Maps to HTTP 507 Insufficient Storage. */
export class QuotaExceededError extends Error {
  override name = 'QuotaExceededError';
  readonly statusCode = 507;
  readonly used: number;
  readonly quota: number;
  constructor(used: number, quota: number, needed: number) {
    super(
      `Not enough storage: this space uses ${formatBytes(used)} of ${formatBytes(quota)} and this upload needs ${formatBytes(needed)} more`,
    );
    this.used = used;
    this.quota = quota;
  }
}

export const formatBytes = (n: number) =>
  n >= 1024 ** 3
    ? `${(n / 1024 ** 3).toFixed(1)} GB`
    : n >= 1024 ** 2
      ? `${(n / 1024 ** 2).toFixed(1)} MB`
      : `${n} bytes`;

export interface SpaceUsage {
  /** Bytes of distinct blobs used by the space's files and photo library, trash included. */
  used: number;
  /** Bytes reserved by uploads in progress. */
  reserved: number;
  /** Null when unlimited. */
  quota: number | null;
}

/**
 * Usage counts each blob once per space, so restoring an old version (which
 * reuses its blob) costs nothing. It is computed in system context: a space's
 * usage includes items the caller may not be able to see.
 */
export async function spaceUsage(
  tx: Tx,
  spaceId: string,
  defaultQuotaBytes: number,
  options: { excludeSessionId?: string } = {},
): Promise<SpaceUsage> {
  return elevated(tx, async () => {
    const [row] = await tx.execute<{ used: string; reserved: string; quota: string | null }>(sql`
      select
        (select coalesce(sum(b.size_bytes), 0) from storage.blobs b
          where b.key in (select v.blob_key from files.versions v
                          join files.nodes n on n.id = v.node_id
                          where n.space_id = ${spaceId}::uuid
                          -- Photos is its own app (CLOUD-4): library originals count too.
                          union
                          select a.blob_key from media.assets a where a.space_id = ${spaceId}::uuid
                          union
                          select a.sidecar_blob_key from media.assets a
                          where a.space_id = ${spaceId}::uuid and a.sidecar_blob_key is not null)) as used,
        (select coalesce(sum(s.size_bytes), 0) from files.upload_sessions s
          where s.space_id = ${spaceId}::uuid and s.status in ('active', 'completing')
            and s.id is distinct from ${options.excludeSessionId ?? null}::uuid) as reserved,
        (select quota_bytes from authz.spaces where id = ${spaceId}::uuid) as quota`);
    const explicit = row?.quota === null || row?.quota === undefined ? null : Number(row.quota);
    return {
      used: Number(row?.used ?? 0),
      reserved: Number(row?.reserved ?? 0),
      quota: explicit ?? (defaultQuotaBytes > 0 ? defaultQuotaBytes : null),
    };
  });
}

/**
 * Throws QuotaExceededError unless `additionalBytes` fit. Takes a per-space
 * transaction lock, so concurrent uploads can't jointly overshoot the quota.
 *
 * A space without a quota has nothing to check: it skips the lock (which would
 * make every upload into the space wait for the one before it to commit) and
 * the usage sum (which grows with the space). A big import into such a space
 * then runs in parallel.
 */
export async function assertQuota(
  tx: Tx,
  spaceId: string,
  additionalBytes: number,
  defaultQuotaBytes: number,
  options: { excludeSessionId?: string } = {},
): Promise<void> {
  const [limit] = await elevated(tx, () =>
    tx.execute<{ quota: string | null }>(
      sql`select quota_bytes as quota from authz.spaces where id = ${spaceId}::uuid`,
    ),
  );
  if ((limit?.quota ?? null) === null && !(defaultQuotaBytes > 0)) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`quota:${spaceId}`}, 0))`);
  const usage = await spaceUsage(tx, spaceId, defaultQuotaBytes, options);
  if (usage.quota !== null && usage.used + usage.reserved + additionalBytes > usage.quota) {
    throw new QuotaExceededError(usage.used + usage.reserved, usage.quota, additionalBytes);
  }
}

/** An upload is bigger than this installation allows. Maps to HTTP 413. */
export class UploadTooLargeError extends Error {
  override name = 'UploadTooLargeError';
  readonly statusCode = 413;
  constructor(limit: number) {
    super(`Uploads on this installation can be at most ${formatBytes(limit)}`);
  }
}

/** How many bytes an upload may have, and the error for going over. */
export interface UploadAllowance {
  /** Infinity when nothing limits it. */
  limit: number;
  exceeded: (bytes: number) => Error;
}

/**
 * What a new upload into a space may add before a single byte is stored:
 * the space's free quota and the installation's largest upload
 * (`maxUploadBytes`, 0 = none), whichever is smaller. Takes no lock: the
 * commit re-checks the quota under one. Security review M3.
 */
export async function uploadAllowance(
  tx: Tx,
  spaceId: string,
  defaultQuotaBytes: number,
  maxUploadBytes: number,
): Promise<UploadAllowance> {
  const max = maxUploadBytes > 0 ? maxUploadBytes : Infinity;
  const tooLarge = (): UploadAllowance => ({
    limit: max,
    exceeded: () => new UploadTooLargeError(max),
  });
  const [limit] = await elevated(tx, () =>
    tx.execute<{ quota: string | null }>(
      sql`select quota_bytes as quota from authz.spaces where id = ${spaceId}::uuid`,
    ),
  );
  if ((limit?.quota ?? null) === null && !(defaultQuotaBytes > 0)) return tooLarge();
  const usage = await spaceUsage(tx, spaceId, defaultQuotaBytes);
  if (usage.quota === null) return tooLarge();
  const used = usage.used + usage.reserved;
  const free = Math.max(0, usage.quota - used);
  if (max <= free) return tooLarge();
  const quota = usage.quota;
  return { limit: free, exceeded: (bytes) => new QuotaExceededError(used, quota, bytes) };
}

/**
 * Passes `body` through, failing as soon as more than `allowance.limit`
 * bytes have arrived, so a body without a length (chunked) can't fill the
 * disk before the quota is checked at the end. The storage backends delete
 * what they wrote when their input fails.
 *
 * Reads only as fast as storage takes it, and never destroys the source:
 * for an HTTP request that would drop the connection before the error
 * response could be sent. The server closes the connection after
 * responding instead.
 */
export function limitUpload(body: Readable, allowance: UploadAllowance): Readable {
  if (allowance.limit === Infinity) return body;
  const source = body.iterator({ destroyOnReturn: false });
  return Readable.from(
    (async function* () {
      let seen = 0;
      for await (const chunk of source as AsyncIterable<Buffer | string>) {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        seen += bytes.length;
        if (seen > allowance.limit) throw allowance.exceeded(seen);
        yield bytes;
      }
    })(),
    { objectMode: false },
  );
}
