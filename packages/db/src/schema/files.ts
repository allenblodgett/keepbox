import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { createdAt, id, updatedAt } from './_shared.ts';
import { spaces } from './authz.ts';
import { blobs, pools } from './storage.ts';

/** `files` schema: the folder/file tree and immutable versions (CLOUD-3, ADR-0007). */
export const files = pgSchema('files');

export const nodes = files.table(
  'nodes',
  {
    id: id(),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id').references((): AnyPgColumn => nodes.id, { onDelete: 'cascade' }),
    /**
     * Ancestor IDs, root first. Maintained by a trigger. Lets permission checks
     * cover inherited folder grants without recursive queries.
     */
    path: uuid('path')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    kind: text('kind', { enum: ['folder', 'file'] }).notNull(),
    name: text('name').notNull(),
    currentVersionId: uuid('current_version_id'),
    createdBy: uuid('created_by'),
    trashedAt: timestamp('trashed_at', { withTimezone: true }),
    trashedBy: uuid('trashed_by'),
    /**
     * The node the user actually trashed. Trashing a folder marks its whole
     * subtree with the folder's ID, so restoring brings back exactly that set,
     * and items trashed separately beforehand stay in the trash.
     */
    trashRootId: uuid('trash_root_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('nodes_sibling_name_unique')
      .on(
        t.spaceId,
        sql`coalesce(${t.parentId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
        sql`lower(${t.name})`,
      )
      .where(sql`${t.trashedAt} is null`),
    index('nodes_parent_idx').on(t.parentId),
    index('nodes_path_idx').using('gin', t.path),
    index('nodes_trash_idx')
      .on(t.spaceId, t.trashedAt)
      .where(sql`${t.trashedAt} is not null and ${t.trashRootId} = ${t.id}`),
    check('nodes_kind_valid', sql`${t.kind} in ('folder', 'file')`),
    check(
      'nodes_name_valid',
      sql`length(${t.name}) between 1 and 255 and position('/' in ${t.name}) = 0`,
    ),
  ],
);

export const versions = files.table(
  'versions',
  {
    id: id(),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    /** 1, 2, 3… per file, assigned by trigger. */
    versionNumber: integer('version_number').notNull().default(0),
    /** Set when this version was created by restoring an older one. */
    restoredFromId: uuid('restored_from_id'),
    storagePool: text('storage_pool').notNull().default('default'),
    blobKey: text('blob_key')
      .notNull()
      .references(() => blobs.key, { onDelete: 'restrict' }),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    mimeType: text('mime_type'),
    /**
     * When this content was last changed where it came from (the uploader's
     * file time), if they said. Shown as the file's "Modified"; null means
     * when the version was made here.
     */
    fileModifiedAt: timestamp('file_modified_at', { withTimezone: true }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('versions_node_number_unique').on(t.nodeId, t.versionNumber),
    index('versions_blob_idx').on(t.blobKey),
    check('versions_sha256_hex', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check('versions_size_nonnegative', sql`${t.sizeBytes} >= 0`),
  ],
);

/**
 * Resumable upload sessions (CLOUD-19). A session reserves quota, holds the
 * storage-level multipart upload, and survives client disconnects and API
 * restarts. Parts are recorded as they arrive, so a client can always ask
 * what's missing and resume from there.
 */
export const uploadSessions = files.table(
  'upload_sessions',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id'),
    name: text('name').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    chunkSize: integer('chunk_size').notNull(),
    expectedSha256: text('expected_sha256'),
    contentType: text('content_type'),
    onConflict: text('on_conflict', { enum: ['version', 'rename', 'fail'] })
      .notNull()
      .default('version'),
    blobKey: text('blob_key').notNull(),
    /** Where the finished upload goes: a file in Files, or a photo/video in Photos (CLOUD-4). */
    target: text('target', { enum: ['files', 'media'] })
      .notNull()
      .default('files'),
    /** For Photos: the file's modified time on the uploading device. */
    fileModifiedAt: timestamp('file_modified_at', { withTimezone: true }),
    /** The pool the multipart upload was started in (CLOUD-38). */
    storagePool: text('storage_pool')
      .notNull()
      .default('default')
      .references(() => pools.id, { onDelete: 'restrict' }),
    storageUploadId: text('storage_upload_id').notNull(),
    status: text('status', {
      enum: ['active', 'completing', 'completed', 'cancelled', 'expired', 'failed'],
    })
      .notNull()
      .default('active'),
    resultNodeId: uuid('result_node_id'),
    /** For Photos uploads: the library item it became (or already was). */
    resultAssetId: uuid('result_asset_id'),
    error: text('error'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('upload_sessions_user_idx').on(t.userId, t.status),
    index('upload_sessions_active_space_idx')
      .on(t.spaceId)
      .where(sql`${t.status} in ('active', 'completing')`),
    index('upload_sessions_expiry_idx')
      .on(t.expiresAt)
      .where(sql`${t.status} = 'active'`),
    check('upload_sessions_size_nonnegative', sql`${t.sizeBytes} >= 0`),
  ],
);

export const uploadParts = files.table(
  'upload_parts',
  {
    sessionId: uuid('session_id')
      .notNull()
      .references(() => uploadSessions.id, { onDelete: 'cascade' }),
    partNumber: integer('part_number').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    etag: text('etag').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.partNumber] })],
);

/**
 * WOPI locks (CLOUD-28): an office server holds a lock on a file while it's
 * open for editing. Lock strings are the office server's, up to 1024 chars;
 * they lapse after 30 minutes unless refreshed. System-only table.
 */
export const wopiLocks = files.table('wopi_locks', {
  nodeId: uuid('node_id')
    .primaryKey()
    .references(() => nodes.id, { onDelete: 'cascade' }),
  lock: text('lock').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
});

/** "Extract here" on a zip, done on the server (CLOUD-51). */
export const extractJobs = files.table(
  'extract_jobs',
  {
    id: id(),
    userId: uuid('user_id').notNull(),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    /** The archive, and the exact version being extracted. */
    nodeId: uuid('node_id').notNull(),
    versionId: uuid('version_id').notNull(),
    archiveName: text('archive_name').notNull(),
    /** The folder the archive's contents go into (created for the job). */
    targetId: uuid('target_id'),
    status: text('status', { enum: ['queued', 'running', 'done', 'failed', 'cancelled'] })
      .notNull()
      .default('queued'),
    cancelRequested: integer('cancel_requested').notNull().default(0),
    totalEntries: integer('total_entries'),
    doneEntries: integer('done_entries').notNull().default(0),
    totalBytes: bigint('total_bytes', { mode: 'number' }),
    doneBytes: bigint('done_bytes', { mode: 'number' }).notNull().default(0),
    /** Entries left out (Mac clutter, links), for the summary. */
    skipped: integer('skipped').notNull().default(0),
    error: text('error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('extract_jobs_user_idx').on(t.userId, t.createdAt)],
);

/**
 * The change journal sync clients read (ADR-0042): one row per visible change
 * to a node, written by triggers. `xid` is the writing transaction, so readers
 * only take rows from transactions older than every one still running and
 * never skip a late commit. `path` is the node's ancestors at the time (a move
 * writes the old and the new), so a feed for one folder sees items leave it.
 * System-only; kept 30 days.
 */
export const changes = files.table(
  'changes',
  {
    seq: bigint('seq', { mode: 'bigint' }).primaryKey().generatedAlwaysAsIdentity(),
    xid: bigint('xid', { mode: 'bigint' }).notNull(),
    spaceId: uuid('space_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    path: uuid('path').array().notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('changes_space_order_idx').on(t.spaceId, t.xid, t.seq),
    index('changes_at_idx').on(t.at),
  ],
);

/** The oldest transaction the journal still covers (ADR-0042); older cursors must resync. */
export const changesHorizon = files.table('changes_horizon', {
  id: integer('id').primaryKey().default(1),
  xid: bigint('xid', { mode: 'bigint' }).notNull(),
});
