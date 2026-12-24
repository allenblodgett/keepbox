import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  real,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';
import { createdAt, id, updatedAt } from './_shared.ts';
import { spaces } from './authz.ts';
import { users } from './identity.ts';
import { blobs } from './storage.ts';

/**
 * `media` schema: photo/video assets are records of their own, independent of
 * the file tree (CLOUD-4, CLOUD-22). An asset may have come from a file version,
 * but deleting or moving that file doesn't change the asset.
 */
export const media = pgSchema('media');

export const assets = media.table(
  'assets',
  {
    id: id(),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['photo', 'video'] }).notNull(),
    /** Optional provenance; a reference by ID, not a foreign key (ADR-0005). */
    sourceVersionId: uuid('source_version_id'),
    storagePool: text('storage_pool').notNull().default('default'),
    blobKey: text('blob_key')
      .notNull()
      .references(() => blobs.key, { onDelete: 'restrict' }),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    mimeType: text('mime_type').notNull(),
    takenAt: timestamp('taken_at', { withTimezone: true }),
    width: integer('width'),
    height: integer('height'),
    durationMs: integer('duration_ms'),
    /** The file name it arrived with, for downloads and search. */
    originalName: text('original_name'),
    /** The file's own modified time from the uploading device: the fallback date for pictures without EXIF. */
    fileModifiedAt: timestamp('file_modified_at', { withTimezone: true }),
    /** An XMP sidecar uploaded with a RAW photo (CLOUD-23): its edits win over the file's own. */
    sidecarBlobKey: text('sidecar_blob_key').references(() => blobs.key, { onDelete: 'set null' }),
    // Extracted metadata (CLOUD-23). Written only by ingestion; originals are never modified.
    /** UTC offset the photo was taken in, e.g. "-06:00", when known. */
    takenTz: text('taken_tz'),
    /** EXIF orientation (1–8). width/height above are as displayed (already rotated). */
    orientation: smallint('orientation'),
    cameraMake: text('camera_make'),
    cameraModel: text('camera_model'),
    lensModel: text('lens_model'),
    iso: integer('iso'),
    fNumber: real('f_number'),
    /** Shutter speed as photographers write it, e.g. "1/250". */
    exposureTime: text('exposure_time'),
    focalLength: real('focal_length'),
    latitude: doublePrecision('latitude'),
    longitude: doublePrecision('longitude'),
    altitude: real('altitude'),
    city: text('city'),
    country: text('country'),
    colorProfile: text('color_profile'),
    /** Everything else worth keeping (curated, small). */
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    metadataExtractedAt: timestamp('metadata_extracted_at', { withTimezone: true }),
    metadataError: text('metadata_error'),
    /** When thumbnails/previews were last rendered, and why they couldn't be (CLOUD-24). */
    derivativesAt: timestamp('derivatives_at', { withTimezone: true }),
    derivativesError: text('derivatives_error'),
    /** When faces were last looked for (CLOUD-44), and why that failed. */
    /**
     * Perceptual fingerprint (64-bit dHash of the thumbnail, CLOUD-26):
     * near-identical pictures differ in only a few bits.
     */
    fingerprint: bigint('fingerprint', { mode: 'bigint' }),
    facesAt: timestamp('faces_at', { withTimezone: true }),
    facesError: text('faces_error'),
    // User-owned metadata (CLOUD-22): never written by ingestion.
    title: text('title'),
    description: text('description'),
    /** 0 = unrated, 1–5 stars. */
    rating: smallint('rating').notNull().default(0),
    /** Hidden from the timeline but kept in albums and search ("archive"). */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /** In the library's trash; purged after the retention period. */
    trashedAt: timestamp('trashed_at', { withTimezone: true }),
    /** Timeline order: when it was taken, else the file's modified time, else when it arrived. */
    sortAt: timestamp('sort_at', { withTimezone: true })
      .notNull()
      .generatedAlwaysAs(sql`coalesce(taken_at, file_modified_at, created_at)`),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Timeline: newest first, keyset-paginated on (sort_at, id).
    index('assets_timeline_idx')
      .on(t.spaceId, t.sortAt.desc(), t.id.desc())
      .where(sql`${t.trashedAt} is null`),
    // One live asset per content per space: re-importing is idempotent (CLOUD-26).
    uniqueIndex('assets_space_sha256_unique')
      .on(t.spaceId, t.sha256)
      .where(sql`${t.trashedAt} is null`),
    index('assets_blob_idx').on(t.blobKey),
    check('assets_kind_valid', sql`${t.kind} in ('photo', 'video')`),
    check('assets_sha256_hex', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check('assets_rating_range', sql`${t.rating} between 0 and 5`),
    index('assets_location_idx')
      .on(t.spaceId, t.latitude, t.longitude)
      .where(sql`${t.latitude} is not null`),
  ],
);

/**
 * Collections group albums (e.g. "Trips" holding one album per trip). They
 * belong to a space, like albums.
 */
export const collections = media.table(
  'collections',
  {
    id: id(),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('collections_space_idx').on(t.spaceId)],
);

/** Per-person favorites: my hearts don't change what you see. */
export const favorites = media.table(
  'favorites',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.assetId] }),
    index('favorites_asset_idx').on(t.assetId),
  ],
);

/** Tags are per space, shared by everyone who can edit there. */
export const tags = media.table(
  'tags',
  {
    id: id(),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('tags_space_name_unique').on(t.spaceId, sql`lower(${t.name})`)],
);

export const assetTags = media.table(
  'asset_tags',
  {
    assetId: uuid('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    tagId: uuid('tag_id')
      .notNull()
      .references(() => tags.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.assetId, t.tagId] }), index('asset_tags_tag_idx').on(t.tagId)],
);

export const albums = media.table(
  'albums',
  {
    id: id(),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description'),
    coverAssetId: uuid('cover_asset_id'),
    collectionId: uuid('collection_id').references(() => collections.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('albums_space_idx').on(t.spaceId)],
);

export const albumItems = media.table(
  'album_items',
  {
    albumId: uuid('album_id')
      .notNull()
      .references(() => albums.id, { onDelete: 'cascade' }),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    position: integer('position').notNull().default(0),
    addedBy: uuid('added_by'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.albumId, t.assetId] }),
    index('album_items_asset_idx').on(t.assetId),
  ],
);

export const DERIVATIVE_KINDS = ['thumb', 'preview', 'poster', 'video'] as const;

/**
 * Generated renditions of an asset (CLOUD-24): grid thumbnails, full-screen
 * previews, video posters and browser-playable video. Stored as blobs like
 * originals (so pools, GC and RESTRICT apply), keyed by asset and kind.
 * `recipe` is the rendering recipe's version: bumping it regenerates.
 */
export const derivatives = media.table(
  'derivatives',
  {
    assetId: uuid('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: DERIVATIVE_KINDS }).notNull(),
    recipe: integer('recipe').notNull(),
    storagePool: text('storage_pool').notNull(),
    blobKey: text('blob_key')
      .notNull()
      .references(() => blobs.key, { onDelete: 'restrict' }),
    mimeType: text('mime_type').notNull(),
    width: integer('width'),
    height: integer('height'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.assetId, t.kind] }),
    index('derivatives_blob_idx').on(t.blobKey),
    check('derivatives_kind_valid', sql`${t.kind} in ('thumb', 'preview', 'poster', 'video')`),
  ],
);

/**
 * Per-library settings (CLOUD-44). Face recognition is biometric processing:
 * off unless the installation allows it AND the library opts in.
 */
export const librarySettings = media.table('library_settings', {
  spaceId: uuid('space_id')
    .primaryKey()
    .references(() => spaces.id, { onDelete: 'cascade' }),
  facesEnabled: boolean('faces_enabled').notNull().default(false),
  facesChangedBy: uuid('faces_changed_by'),
  facesChangedAt: timestamp('faces_changed_at', { withTimezone: true }),
  /** When faces were last grouped into people (lets queued regroups skip redundant work). */
  regroupedAt: timestamp('regrouped_at', { withTimezone: true }),
});

/** A person in a library: a group of faces, named or not. */
export const people = media.table(
  'people',
  {
    id: id(),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    name: text('name'),
    hidden: boolean('hidden').notNull().default(false),
    coverFaceId: uuid('cover_face_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('people_space_idx').on(t.spaceId)],
);

/**
 * A face found in a library item: where it is, and its 128-number SFace
 * vector (L2-normalised, so cosine similarity is a dot product).
 */
export const faces = media.table(
  'faces',
  {
    id: id(),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    personId: uuid('person_id').references(() => people.id, { onDelete: 'set null' }),
    /** Box relative to the picture (0–1). */
    boxX: real('box_x').notNull(),
    boxY: real('box_y').notNull(),
    boxW: real('box_w').notNull(),
    boxH: real('box_h').notNull(),
    landmarks: jsonb('landmarks').$type<[number, number][]>().notNull(),
    score: real('score').notNull(),
    embedding: vector('embedding', { dimensions: 128 }).notNull(),
    /** Who put the face with its person: grouping ('auto') or a person ('user'). */
    assignedBy: text('assigned_by', { enum: ['auto', 'user'] }),
    /** Confirmed by a person: regrouping never moves it. */
    locked: boolean('locked').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    index('faces_asset_idx').on(t.assetId),
    index('faces_space_person_idx').on(t.spaceId, t.personId),
    index('faces_embedding_idx').using('hnsw', t.embedding.op('vector_cosine_ops')),
  ],
);

/** "Not this person": answers that keep a face out of a person for good. */
export const faceRejections = media.table(
  'face_rejections',
  {
    faceId: uuid('face_id')
      .notNull()
      .references(() => faces.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.faceId, t.personId] })],
);

/** "These aren't duplicates": pairs the duplicate finder won't suggest again (CLOUD-26). */
export const notDuplicates = media.table(
  'not_duplicates',
  {
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    /** The pair, smaller id first. */
    assetA: uuid('asset_a')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    assetB: uuid('asset_b')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.assetA, t.assetB] }),
    index('not_duplicates_space_idx').on(t.spaceId),
    check('not_duplicates_ordered', sql`${t.assetA} < ${t.assetB}`),
  ],
);
