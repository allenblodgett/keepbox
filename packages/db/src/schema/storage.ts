import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * `storage` schema: the ledger of every object in blob storage (ADR-0007,
 * CLOUD-20). File versions and media assets reference rows here by foreign
 * key, so a blob that anything still uses can never be deleted. Garbage
 * collection only ever removes ledger rows (and their objects) that nothing
 * references. System-only: users never touch this table directly.
 */
export const storage = pgSchema('storage');

export const POOL_PROVIDERS = [
  'builtin',
  'local',
  'aws',
  'r2',
  'b2',
  'minio',
  'garage',
  'generic',
] as const;

/**
 * Storage pools (CLOUD-38): where blobs live. `default` is the built-in pool
 * configured by environment variables (it can't be edited from the UI). The
 * others are added by an administrator: S3-compatible buckets, or folders on
 * the server's own disks (`local`, settings `{path}`, no credentials). Credentials are
 * sealed with a key derived from APP_SECRET (never stored or returned in the
 * clear). A pool with blobs can't be deleted: the ledger references it.
 */
export const pools = storage.table(
  'pools',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    provider: text('provider', { enum: POOL_PROVIDERS }).notNull(),
    /** Endpoint, region, bucket, path style, SSE; never secrets. */
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
    /** `{accessKeyId, secretAccessKey}`, sealed (AES-256-GCM). Null for the built-in and local pools. */
    credentials: text('credentials'),
    /** Last four characters of the access key id, so admins can tell keys apart. */
    accessKeyHint: text('access_key_hint'),
    /** When false, existing data stays readable but new files go elsewhere. */
    acceptingWrites: boolean('accepting_writes').notNull().default(true),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    lastCheckOk: boolean('last_check_ok'),
    lastCheckError: text('last_check_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('pools_id_slug', sql`${t.id} ~ '^[a-z0-9][a-z0-9-]{1,39}$'`),
    check(
      'pools_credentials_kind',
      sql`(${t.provider} in ('builtin', 'local')) = (${t.credentials} is null)`,
    ),
  ],
);

export const blobs = storage.table(
  'blobs',
  {
    key: text('key').primaryKey(),
    storagePool: text('storage_pool')
      .notNull()
      .default('default')
      .references(() => pools.id, { onDelete: 'restrict' }),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    contentType: text('content_type'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('blobs_sha256_idx').on(t.sha256),
    index('blobs_pool_idx').on(t.storagePool),
    check('blobs_sha256_hex', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check('blobs_size_nonnegative', sql`${t.sizeBytes} >= 0`),
  ],
);

/**
 * Spaces whose readable folder copy is out of date (folder pools show files
 * under their real names; see mirror.ts in @keepbox/files). Statement-level
 * triggers on files, versions, library items and spaces add rows here; the
 * worker picks them up within seconds. One row per space, however many
 * changes, so a big move costs one catch-up.
 */
export const mirrorDirty = storage.table('mirror_dirty', {
  spaceId: uuid('space_id').primaryKey(),
  since: timestamp('since', { withTimezone: true }).notNull().defaultNow(),
});
