import { authorize, forbidden, invalid, notFound, type ResourceRef } from '@keepbox/authz';
import { elevated, schema, withLink, withPrincipal, type Database, type Tx } from '@keepbox/db';
import {
  assertQuota,
  limitUpload,
  uploadAllowance,
  UploadTooLargeError,
  validateName,
  type StoragePools,
} from '@keepbox/files';
import { publishEvent } from '@keepbox/queue';
import { IntegrityError, newBlobKey, type ByteRange, type PutResult } from '@keepbox/storage';
import type { Readable } from 'node:stream';
import { mediaKind } from './metadata.ts';
import { buildXmp, hasSidecarFields, sidecarName } from './xmp.ts';
import { pairKey, similarGroups } from './similar.ts';
import type { ArchiveEntry } from '@keepbox/files';
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';

export type Asset = typeof schema.assets.$inferSelect;

/**
 * Who is asking: a signed-in person (their user id), or a public album link
 * (CLOUD-26). Row-level security limits a link to its album and its items.
 */
export type Viewer = string | { linkId: string };
const NOBODY = '00000000-0000-0000-0000-000000000000';
/** The user id for per-person data (favorites); links have none. */
const personOf = (who: Viewer) => (typeof who === 'string' ? who : NOBODY);
export type Album = typeof schema.albums.$inferSelect;
export type Collection = typeof schema.collections.$inferSelect;

/** What the timeline and albums show for each item. */
export interface AssetSummary {
  id: string;
  spaceId: string;
  kind: 'photo' | 'video';
  mimeType: string;
  originalName: string | null;
  title: string | null;
  takenAt: Date | null;
  sortAt: Date;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  rating: number;
  favorite: boolean;
  archived: boolean;
  /**
   * Renditions that exist, each with a short content hash to use as a cache
   * key in URLs (CLOUD-24). Empty until the worker has rendered them.
   */
  renditions: Partial<Record<'thumb' | 'preview' | 'poster' | 'video', string>>;
}

export interface TimelineQuery {
  spaceId?: string | undefined;
  /** Opaque cursor from the previous page. */
  cursor?: string | undefined;
  limit?: number | undefined;
  kind?: 'photo' | 'video' | undefined;
  favorites?: boolean | undefined;
  /** Show the archive instead of the main timeline. */
  archived?: boolean | undefined;
  /** Show the library trash instead. */
  trashed?: boolean | undefined;
  tagId?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  /** Free text over name, title, description, place and tags. */
  q?: string | undefined;
  /** Exactly this place: a city, a country, or "City, Country". */
  place?: string | undefined;
  /** Pictures this person is in (CLOUD-44). */
  personId?: string | undefined;
  /** Newest first (the default) or oldest first. */
  order?: 'newest' | 'oldest' | undefined;
}

const assetRef = (id: string): ResourceRef => ({ type: 'media.asset', id });
const albumRef = (id: string): ResourceRef => ({ type: 'media.album', id });

const encodeCursor = (sortAt: Date, id: string) =>
  Buffer.from(`${sortAt.toISOString()}|${id}`).toString('base64url');
function decodeCursor(cursor: string): { sortAt: string; id: string } {
  const [sortAt, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  if (!sortAt || !id || Number.isNaN(Date.parse(sortAt)) || !/^[0-9a-f-]{36}$/.test(id)) {
    throw invalid('Invalid cursor');
  }
  return { sortAt, id };
}

/** `{thumb: 'abc123…', …}` for an asset, as a select expression. */
const renditionsOf = sql<Record<string, string> | null>`(
  select json_object_agg(d.kind, left(d.sha256, 12)) from media.derivatives d
  where d.asset_id = ${sql.raw('"assets"."id"')})`;

const summary = (
  a: Asset,
  favorite: boolean,
  renditions: Record<string, string> | null,
): AssetSummary => ({
  id: a.id,
  spaceId: a.spaceId,
  kind: a.kind,
  mimeType: a.mimeType,
  originalName: a.originalName,
  title: a.title,
  takenAt: a.takenAt,
  sortAt: a.sortAt,
  width: a.width,
  height: a.height,
  durationMs: a.durationMs,
  rating: a.rating,
  favorite,
  archived: a.archivedAt !== null,
  renditions: renditions ?? {},
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A uuid[] parameter. postgres.js can't bind a JS array to an array
 * placeholder through drizzle's `sql`, so it's passed as one validated
 * array literal.
 */
function uuidArray(ids: string[]) {
  if (!ids.every((id) => UUID.test(id))) throw invalid('Invalid id');
  return sql`${`{${ids.join(',')}}`}::uuid[]`;
}

const MAX_PAGE = 500;
/** Items in one download (zip entries are listed in memory). */
const MAX_EXPORT = 50_000;
/** Files in one import from Files. */
const MAX_IMPORT = 20_000;
const TITLE_MAX = 200;
const DESCRIPTION_MAX = 5000;

/**
 * The photo and video library (CLOUD-4, CLOUD-22). Assets, albums,
 * collections, tags and favorites are records of their own: they don't
 * depend on where (or whether) the file still sits in the file tree.
 *
 * Every call runs as the caller (`withPrincipal`), so row-level security
 * decides what exists for them; the authorization engine checks the action.
 */
export interface ImportInput {
  spaceId: string;
  name: string;
  body: Readable;
  contentType?: string | undefined;
  expectedSize?: number | undefined;
  /** The file's modified time on the uploading device (the date fallback for pictures without EXIF). */
  fileModifiedAt?: Date | undefined;
}

export type ImportResult =
  | { status: 'added'; assetId: string }
  /** The same picture is already in this library: nothing new was stored. */
  | { status: 'duplicate'; assetId: string }
  /** An XMP sidecar, attached to the photo with the same name. */
  | { status: 'sidecar'; assetId: string };

const baseName = (name: string) => name.replace(/\.[^.]+$/, '');

export class MediaLibrary {
  readonly #db: Database;
  readonly #pools: StoragePools;
  readonly #defaultQuotaBytes: number;
  readonly #maxUploadBytes: number;

  constructor(
    db: Database,
    pools: StoragePools,
    options: { defaultQuotaBytes?: number; maxUploadBytes?: number } = {},
  ) {
    this.#db = db;
    this.#pools = pools;
    this.#defaultQuotaBytes = options.defaultQuotaBytes ?? 0;
    this.#maxUploadBytes = options.maxUploadBytes ?? 0;
  }

  // -------------------------------------------------------------------- upload

  /**
   * Adds an uploaded photo or video straight to a library (Photos is its own
   * app, separate from Files). The bytes go to the space's storage pool and
   * count against its quota. The same content already in the library is
   * recognised and not stored twice. An `.xmp` sidecar is attached to the
   * photo with the same base name, and its metadata re-read.
   */
  async importUpload(userId: string, input: ImportInput): Promise<ImportResult> {
    const { pool, allowance } = await this.#as(userId, async (tx) => {
      await this.prepareImport(tx, { ...input, size: input.expectedSize });
      const max = this.#maxUploadBytes;
      if (max > 0 && input.expectedSize !== undefined && input.expectedSize > max)
        throw new UploadTooLargeError(max);
      return {
        pool: await this.#pools.writePool(tx, input.spaceId),
        allowance: await uploadAllowance(tx, input.spaceId, this.#defaultQuotaBytes, max),
      };
    });
    const store = await this.#pools.store(pool);
    let stored: PutResult;
    try {
      // A body of unknown length is cut off once it outgrows the quota or upload limit.
      stored = await store.put(newBlobKey(), limitUpload(input.body, allowance), {
        ...(input.contentType && { contentType: input.contentType }),
        ...(input.expectedSize !== undefined && { expectedSize: input.expectedSize }),
      });
    } catch (err) {
      if (err instanceof IntegrityError) throw invalid(`Upload rejected: ${err.message}`);
      throw err;
    }

    let keep = false;
    try {
      const result = await this.#as(userId, (tx) =>
        this.commitImport(tx, userId, input, stored, pool),
      );
      keep = result.status !== 'duplicate';
      return result;
    } catch (err) {
      // Two uploads of the same picture at once: the loser becomes a duplicate.
      const winner = await this.#duplicateAfterRace(userId, err, input.spaceId, stored.sha256);
      if (winner) return winner;
      throw err;
    } finally {
      // Nothing recorded it (a duplicate, or a failure): don't leave the object behind.
      if (!keep) await store.delete(stored.key).catch(() => {});
    }
  }

  /**
   * Checks an upload before any bytes are stored: a valid name, a photo,
   * video or sidecar, permission to add to the library, and room in its
   * quota. Used by simple uploads and by resumable upload sessions (CLOUD-19).
   */
  async prepareImport(
    tx: Tx,
    input: {
      spaceId: string;
      name: string;
      contentType?: string | undefined;
      size?: number | undefined;
    },
  ) {
    // The same rules as Files: no `.`/`..`, slashes, control or invisible characters.
    const name = validateName(input.name);
    const sidecar = /\.xmp$/i.test(name);
    const kind = sidecar ? null : mediaKind(input.contentType ?? null, name);
    if (!sidecar && !kind) throw invalid(`“${name}” isn’t a photo or video`);
    await authorize(tx, 'upload', { type: 'authz.space', id: input.spaceId });
    if (input.size !== undefined)
      await assertQuota(tx, input.spaceId, input.size, this.#defaultQuotaBytes);
    return { name, sidecar, kind };
  }

  /**
   * Records stored, verified bytes as a library item (or attaches a sidecar),
   * in the caller's transaction. Re-checks permission and quota. Returns
   * `duplicate` when the same picture is already there: the caller then
   * deletes the stored object.
   */
  async commitImport(
    tx: Tx,
    userId: string,
    input: {
      spaceId: string;
      name: string;
      contentType?: string | undefined;
      fileModifiedAt?: Date | null | undefined;
    },
    stored: PutResult,
    pool: string,
    options: { excludeSessionId?: string } = {},
  ): Promise<ImportResult> {
    const { name, sidecar, kind } = await this.prepareImport(tx, input);
    if (sidecar) {
      const [target] = await tx
        .select({ id: schema.assets.id })
        .from(schema.assets)
        .where(
          and(
            eq(schema.assets.spaceId, input.spaceId),
            isNull(schema.assets.trashedAt),
            sql`lower(regexp_replace(${schema.assets.originalName}, '\\.[^.]+$', '')) = lower(${baseName(name)})`,
          ),
        )
        .orderBy(desc(schema.assets.createdAt))
        .limit(1);
      if (!target)
        throw invalid(
          `Upload “${baseName(name)}” first: this sidecar belongs to a photo with that name`,
        );
      await assertQuota(tx, input.spaceId, stored.size, this.#defaultQuotaBytes, options);
      await elevated(tx, () =>
        tx.insert(schema.blobs).values({
          key: stored.key,
          storagePool: pool,
          sizeBytes: stored.size,
          sha256: stored.sha256,
          contentType: 'application/rdf+xml',
        }),
      );
      await tx
        .update(schema.assets)
        .set({ sidecarBlobKey: stored.key, updatedAt: new Date() })
        .where(eq(schema.assets.id, target.id));
      await publishEvent(
        tx,
        'media.metadata.refresh@v1',
        { assetId: target.id, reason: 'sidecar' },
        { actorId: userId },
      );
      return { status: 'sidecar', assetId: target.id };
    }

    const [existing] = await tx
      .select({ id: schema.assets.id })
      .from(schema.assets)
      .where(
        and(
          eq(schema.assets.spaceId, input.spaceId),
          eq(schema.assets.sha256, stored.sha256),
          isNull(schema.assets.trashedAt),
        ),
      );
    if (existing) return { status: 'duplicate', assetId: existing.id };

    await assertQuota(tx, input.spaceId, stored.size, this.#defaultQuotaBytes, options);
    await elevated(tx, () =>
      tx.insert(schema.blobs).values({
        key: stored.key,
        storagePool: pool,
        sizeBytes: stored.size,
        sha256: stored.sha256,
        contentType: input.contentType ?? null,
      }),
    );
    const [asset] = await tx
      .insert(schema.assets)
      .values({
        spaceId: input.spaceId,
        kind: kind!,
        storagePool: pool,
        blobKey: stored.key,
        sizeBytes: stored.size,
        sha256: stored.sha256,
        mimeType: input.contentType || 'application/octet-stream',
        originalName: name,
        fileModifiedAt: input.fileModifiedAt ?? null,
        createdBy: userId,
      })
      .returning({ id: schema.assets.id });
    await publishEvent(
      tx,
      'media.asset.created@v1',
      { assetId: asset!.id, spaceId: input.spaceId, sourceVersionId: null },
      { actorId: userId },
    );
    return { status: 'added', assetId: asset!.id };
  }

  /** After a unique-violation race, the item that won, reported as a duplicate. */
  async #duplicateAfterRace(
    userId: string,
    err: unknown,
    spaceId: string,
    sha256: string,
  ): Promise<ImportResult | null> {
    if ((err as { cause?: { code?: string } }).cause?.code !== '23505') return null;
    const [winner] = await this.#as(userId, (tx) =>
      tx
        .select({ id: schema.assets.id })
        .from(schema.assets)
        .where(
          and(
            eq(schema.assets.spaceId, spaceId),
            eq(schema.assets.sha256, sha256),
            isNull(schema.assets.trashedAt),
          ),
        ),
    );
    return winner ? { status: 'duplicate', assetId: winner.id } : null;
  }

  #as<T>(who: Viewer, fn: (tx: Tx) => Promise<T>) {
    return typeof who === 'string'
      ? withPrincipal(this.#db, who, fn)
      : withLink(this.#db, who.linkId, fn);
  }

  // ------------------------------------------------------------------ timeline

  /**
   * The timeline: newest first, keyset-paginated so scrolling a library of
   * any size stays fast. Without a space it covers every library you belong
   * to (things shared with you through albums show up in those albums).
   */
  async timeline(userId: string, q: TimelineQuery = {}) {
    const limit = Math.min(Math.max(q.limit ?? 120, 1), MAX_PAGE);
    return this.#as(userId, async (tx) => {
      const rows = await tx
        .select({
          asset: schema.assets,
          favorite: sql<boolean>`${schema.favorites.userId} is not null`,
          renditions: renditionsOf,
        })
        .from(schema.assets)
        .leftJoin(
          schema.favorites,
          and(eq(schema.favorites.assetId, schema.assets.id), eq(schema.favorites.userId, userId)),
        )
        .where(and(...this.#filters(q, userId)))
        .orderBy(
          ...(q.order === 'oldest'
            ? [asc(schema.assets.sortAt), asc(schema.assets.id)]
            : [desc(schema.assets.sortAt), desc(schema.assets.id)]),
        )
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map((r) => summary(r.asset, r.favorite, r.renditions)),
        nextCursor:
          rows.length > limit && last ? encodeCursor(last.asset.sortAt, last.asset.id) : null,
      };
    });
  }

  /** Item counts per month, newest first, for the timeline's date scrubber. */
  async months(userId: string, q: Omit<TimelineQuery, 'cursor' | 'limit'> = {}) {
    return this.#as(userId, async (tx) => {
      const rows = await tx
        .select({
          month: sql<string>`to_char(date_trunc('month', ${schema.assets.sortAt} at time zone 'UTC'), 'YYYY-MM')`,
          count: sql<number>`count(*)::int`,
        })
        .from(schema.assets)
        .leftJoin(
          schema.favorites,
          and(eq(schema.favorites.assetId, schema.assets.id), eq(schema.favorites.userId, userId)),
        )
        .where(and(...this.#filters(q, userId)))
        .groupBy(sql`1`)
        .orderBy(sql`1 desc`);
      return rows;
    });
  }

  #filters(q: TimelineQuery, userId: string) {
    const where = [
      q.spaceId
        ? eq(schema.assets.spaceId, q.spaceId)
        : sql`${schema.assets.spaceId} = any((select authz.my_space_ids('viewer'))::uuid[])`,
      q.trashed ? isNotNull(schema.assets.trashedAt) : isNull(schema.assets.trashedAt),
    ];
    if (!q.trashed)
      where.push(
        q.archived ? isNotNull(schema.assets.archivedAt) : isNull(schema.assets.archivedAt),
      );
    if (q.kind) where.push(eq(schema.assets.kind, q.kind));
    if (q.favorites) where.push(eq(schema.favorites.userId, userId));
    if (q.from) where.push(sql`${schema.assets.sortAt} >= ${q.from.toISOString()}::timestamptz`);
    if (q.to) where.push(sql`${schema.assets.sortAt} < ${q.to.toISOString()}::timestamptz`);
    if (q.tagId) {
      where.push(
        sql`exists (select 1 from media.asset_tags t where t.asset_id = ${schema.assets.id} and t.tag_id = ${q.tagId}::uuid)`,
      );
    }
    if (q.q?.trim()) {
      const like = `%${q.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(sql`(
        ${schema.assets.originalName} ilike ${like} or ${schema.assets.title} ilike ${like}
        or ${schema.assets.description} ilike ${like}
        or ${schema.assets.city} ilike ${like} or ${schema.assets.country} ilike ${like}
        or ${schema.assets.cameraModel} ilike ${like}
        or exists (select 1 from media.asset_tags at join media.tags t on t.id = at.tag_id
                   where at.asset_id = ${schema.assets.id} and t.name ilike ${like}))`);
    }
    if (q.place?.trim()) {
      const [city, country] = q.place.split(',').map((p) => p.trim());
      where.push(
        country
          ? sql`lower(${schema.assets.city}) = lower(${city}) and lower(${schema.assets.country}) = lower(${country})`
          : sql`(lower(${schema.assets.city}) = lower(${city}) or lower(${schema.assets.country}) = lower(${city}))`,
      );
    }
    if (q.personId) {
      where.push(
        sql`exists (select 1 from media.faces f where f.asset_id = ${schema.assets.id} and f.person_id = ${q.personId}::uuid)`,
      );
    }
    if (q.cursor) {
      const c = decodeCursor(q.cursor);
      where.push(
        q.order === 'oldest'
          ? sql`(${schema.assets.sortAt}, ${schema.assets.id}) > (${c.sortAt}::timestamptz, ${c.id}::uuid)`
          : sql`(${schema.assets.sortAt}, ${schema.assets.id}) < (${c.sortAt}::timestamptz, ${c.id}::uuid)`,
      );
    }
    return where;
  }

  /** Places in your libraries, most photographed first (for browsing and filters). */
  async places(userId: string, spaceId?: string) {
    return this.#as(userId, async (tx) => {
      const rows = await tx.execute<{
        city: string | null;
        country: string | null;
        count: number;
        cover: string;
      }>(sql`
        select a.city, a.country, count(*)::int as count,
          (array_agg(a.id order by a.sort_at desc))[1] as cover
        from media.assets a
        where ${spaceId ? sql`a.space_id = ${spaceId}::uuid` : sql`a.space_id = any((select authz.my_space_ids('viewer'))::uuid[])`}
          and a.trashed_at is null and a.archived_at is null
          and (a.city is not null or a.country is not null)
        group by a.city, a.country
        order by count(*) desc, a.country, a.city
        limit 200`);
      return rows.map((r) => ({
        city: r.city,
        country: r.country,
        count: r.count,
        coverAssetId: r.cover,
      }));
    });
  }

  // -------------------------------------------------------------------- assets

  /** One asset in full: metadata, your favorite, tags, albums you can see, and its source file. */
  async get(userId: string, assetId: string) {
    return this.#as(userId, async (tx) => {
      const role = await authorize(tx, 'view', assetRef(assetId));
      const [asset] = await tx.select().from(schema.assets).where(eq(schema.assets.id, assetId));
      if (!asset) throw notFound();
      const [fav] = await tx
        .select()
        .from(schema.favorites)
        .where(and(eq(schema.favorites.assetId, assetId), eq(schema.favorites.userId, userId)));
      const tagRows = await tx
        .select({ id: schema.tags.id, name: schema.tags.name })
        .from(schema.assetTags)
        .innerJoin(schema.tags, eq(schema.tags.id, schema.assetTags.tagId))
        .where(eq(schema.assetTags.assetId, assetId))
        .orderBy(asc(sql`lower(${schema.tags.name})`));
      const albumRows = await tx
        .select({ id: schema.albums.id, title: schema.albums.title })
        .from(schema.albumItems)
        .innerJoin(schema.albums, eq(schema.albums.id, schema.albumItems.albumId))
        .where(eq(schema.albumItems.assetId, assetId))
        .orderBy(asc(schema.albums.title));
      // Where it came from in the file tree, if that file still exists and is visible to you.
      const source = asset.sourceVersionId
        ? ((
            await tx
              .select({
                nodeId: schema.nodes.id,
                name: schema.nodes.name,
                spaceId: schema.nodes.spaceId,
                parentId: schema.nodes.parentId,
              })
              .from(schema.versions)
              .innerJoin(schema.nodes, eq(schema.nodes.id, schema.versions.nodeId))
              .where(
                and(eq(schema.versions.id, asset.sourceVersionId), isNull(schema.nodes.trashedAt)),
              )
          )[0] ?? null)
        : null;
      const renditionRows = await tx
        .select({ kind: schema.derivatives.kind, sha256: schema.derivatives.sha256 })
        .from(schema.derivatives)
        .where(eq(schema.derivatives.assetId, assetId));
      const renditions = Object.fromEntries(
        renditionRows.map((r) => [r.kind, r.sha256.slice(0, 12)]),
      );
      return { asset, role, favorite: !!fav, tags: tagRows, albums: albumRows, source, renditions };
    });
  }

  /** Changes the user-owned metadata (never what ingestion extracted). */
  async update(
    userId: string,
    assetId: string,
    changes: {
      title?: string | null | undefined;
      description?: string | null | undefined;
      rating?: number | undefined;
      archived?: boolean | undefined;
      takenAt?: Date | null | undefined;
    },
  ) {
    if (changes.title && changes.title.length > TITLE_MAX)
      throw invalid(`Titles can be up to ${TITLE_MAX} characters`);
    if (changes.description && changes.description.length > DESCRIPTION_MAX) {
      throw invalid(`Descriptions can be up to ${DESCRIPTION_MAX} characters`);
    }
    if (
      changes.rating !== undefined &&
      (!Number.isInteger(changes.rating) || changes.rating < 0 || changes.rating > 5)
    ) {
      throw invalid('Ratings are 0 to 5 stars');
    }
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'edit', assetRef(assetId));
      const [asset] = await tx
        .update(schema.assets)
        .set({
          ...(changes.title !== undefined && { title: changes.title?.trim() || null }),
          ...(changes.description !== undefined && {
            description: changes.description?.trim() || null,
          }),
          ...(changes.rating !== undefined && { rating: changes.rating }),
          ...(changes.archived !== undefined && {
            archivedAt: changes.archived ? new Date() : null,
          }),
          ...(changes.takenAt !== undefined && { takenAt: changes.takenAt }),
          updatedAt: new Date(),
        })
        .where(eq(schema.assets.id, assetId))
        .returning();
      if (!asset) throw notFound();
      return asset;
    });
  }

  /** Favorites are personal: anyone who can see an asset can heart it. */
  async setFavorite(userId: string, assetId: string, favorite: boolean) {
    await this.#as(userId, async (tx) => {
      await authorize(tx, 'view', assetRef(assetId));
      if (favorite) {
        await tx.insert(schema.favorites).values({ userId, assetId }).onConflictDoNothing();
      } else {
        await tx
          .delete(schema.favorites)
          .where(and(eq(schema.favorites.userId, userId), eq(schema.favorites.assetId, assetId)));
      }
    });
  }

  /** Moves assets to the library trash (recoverable). Albums keep their place for a restore. */
  async trash(userId: string, assetIds: string[]) {
    return this.#bulk(userId, assetIds, 'trash', (tx, ids) =>
      tx
        .update(schema.assets)
        .set({ trashedAt: new Date(), updatedAt: new Date() })
        .where(and(inArray(schema.assets.id, ids), isNull(schema.assets.trashedAt))),
    );
  }

  async restore(userId: string, assetIds: string[]) {
    return this.#bulk(userId, assetIds, 'restore', async (tx, ids) => {
      // If the same content was added again meanwhile, the restored copy would duplicate it.
      const clash = await tx.execute<{ id: string }>(sql`
        select t.id from media.assets t join media.assets l
          on l.space_id = t.space_id and l.sha256 = t.sha256 and l.trashed_at is null
        where t.id = any(${uuidArray(ids)})`);
      if (clash.length) throw invalid('Some of these are already back in the library');
      await tx
        .update(schema.assets)
        .set({ trashedAt: null, updatedAt: new Date() })
        .where(inArray(schema.assets.id, ids));
    });
  }

  /**
   * Deletes assets for good (space owners). The stored original is reclaimed
   * by garbage collection once no file version uses it either.
   */
  async deletePermanently(userId: string, assetIds: string[]) {
    return this.#bulk(userId, assetIds, 'delete_permanently', (tx, ids) =>
      tx.delete(schema.assets).where(inArray(schema.assets.id, ids)),
    );
  }

  async #bulk(
    userId: string,
    assetIds: string[],
    action: 'trash' | 'restore' | 'delete_permanently',
    fn: (tx: Tx, ids: string[]) => Promise<unknown>,
  ) {
    const ids = [...new Set(assetIds)];
    if (!ids.length) return 0;
    if (ids.length > 1000) throw invalid('At most 1000 items at a time');
    return this.#as(userId, async (tx) => {
      for (const id of ids) await authorize(tx, action, assetRef(id));
      await fn(tx, ids);
      return ids.length;
    });
  }

  /** The original bytes (optionally a range), from whichever storage pool holds them. */
  async openOriginal(who: Viewer, assetId: string, range?: ByteRange) {
    const asset = await this.#as(who, async (tx) => {
      await authorize(tx, 'download', assetRef(assetId));
      const [a] = await tx.select().from(schema.assets).where(eq(schema.assets.id, assetId));
      // Links see an album's current items only, never ones in the trash.
      if (!a || (typeof who !== 'string' && a.trashedAt)) throw notFound();
      return a;
    });
    const store = await this.#pools.store(asset.storagePool);
    return { asset, stream: await store.get(asset.blobKey, range) };
  }

  /** A rendition (thumbnail, preview, poster or playable video) from its storage pool. */
  async openRendition(
    who: Viewer,
    assetId: string,
    kind: 'thumb' | 'preview' | 'poster' | 'video',
    range?: ByteRange,
  ) {
    const found = await this.#as(who, async (tx) => {
      await authorize(tx, kind === 'video' ? 'download' : 'preview', assetRef(assetId));
      const [d] = await tx
        .select()
        .from(schema.derivatives)
        .where(and(eq(schema.derivatives.assetId, assetId), eq(schema.derivatives.kind, kind)));
      const [a] = await tx
        .select({ originalName: schema.assets.originalName, trashedAt: schema.assets.trashedAt })
        .from(schema.assets)
        .where(eq(schema.assets.id, assetId));
      if (!d || !a || (typeof who !== 'string' && a.trashedAt)) throw notFound();
      return { derivative: d, originalName: a.originalName };
    });
    const store = await this.#pools.store(found.derivative.storagePool);
    return { ...found, stream: await store.get(found.derivative.blobKey, range) };
  }

  // ---------------------------------------------------------------------- tags

  async listTags(userId: string, spaceId: string) {
    return this.#as(userId, async (tx) => {
      const rows = await tx.execute<{ id: string; name: string; count: number }>(sql`
        select tg.id, tg.name,
          (select count(*)::int from media.asset_tags x join media.assets a on a.id = x.asset_id
            where x.tag_id = tg.id and a.trashed_at is null) as count
        from media.tags tg
        where tg.space_id = ${spaceId}::uuid
        order by lower(tg.name)`);
      return [...rows];
    });
  }

  /** Replaces an asset's tags, creating any new tag names in its space. */
  async setTags(userId: string, assetId: string, names: string[]) {
    const clean = [
      ...new Map(names.map((n) => [n.trim().toLowerCase(), n.trim()])).values(),
    ].filter(Boolean);
    if (clean.some((n) => n.length > 50)) throw invalid('Tags can be up to 50 characters');
    if (clean.length > 50) throw invalid('At most 50 tags per item');
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'edit', assetRef(assetId));
      const [asset] = await tx
        .select({ spaceId: schema.assets.spaceId })
        .from(schema.assets)
        .where(eq(schema.assets.id, assetId));
      if (!asset) throw notFound();
      const ids: string[] = [];
      for (const name of clean) {
        const [existing] = await tx
          .select({ id: schema.tags.id })
          .from(schema.tags)
          .where(
            and(
              eq(schema.tags.spaceId, asset.spaceId),
              sql`lower(${schema.tags.name}) = lower(${name})`,
            ),
          );
        ids.push(
          existing?.id ??
            (
              await tx
                .insert(schema.tags)
                .values({ spaceId: asset.spaceId, name })
                .returning({ id: schema.tags.id })
            )[0]!.id,
        );
      }
      await tx.delete(schema.assetTags).where(eq(schema.assetTags.assetId, assetId));
      if (ids.length)
        await tx.insert(schema.assetTags).values(ids.map((tagId) => ({ assetId, tagId })));
      return clean;
    });
  }

  // -------------------------------------------------------------------- albums

  async listAlbums(userId: string, spaceId?: string) {
    return this.#as(userId, async (tx) => {
      const rows = await tx.execute<{
        id: string;
        space_id: string;
        title: string;
        description: string | null;
        collection_id: string | null;
        cover_asset_id: string | null;
        count: number;
        first_at: string | null;
        last_at: string | null;
        updated_at: string;
        shared_with_me: boolean;
      }>(sql`
        select al.id, al.space_id, al.title, al.description, al.collection_id, al.updated_at,
          -- Someone else's album, shared with you (CLOUD-26).
          not (al.space_id = any((select authz.my_space_ids('viewer'))::uuid[])) as shared_with_me,
          coalesce(al.cover_asset_id, (
            select ai.asset_id from media.album_items ai join media.assets a on a.id = ai.asset_id
            where ai.album_id = al.id and a.trashed_at is null
            order by ai.position, a.sort_at desc limit 1)) as cover_asset_id,
          (select count(*)::int from media.album_items ai join media.assets a on a.id = ai.asset_id
            where ai.album_id = al.id and a.trashed_at is null) as count,
          (select min(a.sort_at) from media.album_items ai join media.assets a on a.id = ai.asset_id
            where ai.album_id = al.id and a.trashed_at is null) as first_at,
          (select max(a.sort_at) from media.album_items ai join media.assets a on a.id = ai.asset_id
            where ai.album_id = al.id and a.trashed_at is null) as last_at
        from media.albums al
        where ${spaceId ? sql`al.space_id = ${spaceId}::uuid` : sql`true`}
        order by al.updated_at desc`);
      // Which of the caller's own albums are shared outside the library (people or
      // links). Grants are only visible to their grantee, so this one lookup runs
      // elevated, limited to albums in the caller's own libraries.
      const own = rows.filter((r) => !r.shared_with_me).map((r) => r.id);
      const sharedOut = new Set(
        own.length
          ? (
              await elevated(tx, () =>
                tx.execute<{ id: string }>(sql`
                  select distinct resource_id as id from authz.grants
                  where resource_type = 'media.album' and resource_id = any(${uuidArray(own)})
                    and (expires_at is null or expires_at > now())`),
              )
            ).map((r) => r.id)
          : [],
      );
      return rows.map((r) => ({
        id: r.id,
        spaceId: r.space_id,
        title: r.title,
        description: r.description,
        collectionId: r.collection_id,
        coverAssetId: r.cover_asset_id,
        count: r.count,
        firstAt: r.first_at ? new Date(r.first_at) : null,
        lastAt: r.last_at ? new Date(r.last_at) : null,
        updatedAt: new Date(r.updated_at),
        sharedWithMe: r.shared_with_me,
        sharedOut: sharedOut.has(r.id),
      }));
    });
  }

  async createAlbum(
    userId: string,
    input: {
      spaceId: string;
      title: string;
      description?: string | null | undefined;
      collectionId?: string | null | undefined;
      assetIds?: string[] | undefined;
    },
  ) {
    const title = input.title.trim();
    if (!title || title.length > TITLE_MAX)
      throw invalid(`Album titles must be 1–${TITLE_MAX} characters`);
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'upload', { type: 'authz.space', id: input.spaceId });
      const [album] = await tx
        .insert(schema.albums)
        .values({
          spaceId: input.spaceId,
          title,
          description: input.description?.trim() || null,
          collectionId: input.collectionId ?? null,
          createdBy: userId,
        })
        .returning();
      if (input.assetIds?.length) await this.#addItems(tx, album!, input.assetIds, userId);
      return album!;
    });
  }

  /** An album with its items in album order (manual position, then date). */
  async getAlbum(who: Viewer, albumId: string) {
    const userId = personOf(who);
    return this.#as(who, async (tx) => {
      const role = await authorize(tx, 'view', albumRef(albumId));
      const [album] = await tx.select().from(schema.albums).where(eq(schema.albums.id, albumId));
      if (!album) throw notFound();
      const rows = await tx
        .select({
          asset: schema.assets,
          favorite: sql<boolean>`${schema.favorites.userId} is not null`,
          renditions: renditionsOf,
        })
        .from(schema.albumItems)
        .innerJoin(schema.assets, eq(schema.assets.id, schema.albumItems.assetId))
        .leftJoin(
          schema.favorites,
          and(eq(schema.favorites.assetId, schema.assets.id), eq(schema.favorites.userId, userId)),
        )
        .where(and(eq(schema.albumItems.albumId, albumId), isNull(schema.assets.trashedAt)))
        .orderBy(asc(schema.albumItems.position), asc(schema.assets.sortAt), asc(schema.assets.id));
      return { album, role, items: rows.map((r) => summary(r.asset, r.favorite, r.renditions)) };
    });
  }

  /**
   * An export (CLOUD-26): originals, plus (optionally) an XMP sidecar next to
   * each with what people added in Keepbox (title, caption, rating, tags, named
   * people), so other apps pick it up. A whole library is laid out by year
   * and month, with `albums.json` listing each album's items.
   */
  async exportEntries(
    userId: string,
    scope: { assetIds: string[] } | { albumId: string } | { spaceId: string },
    options: { sidecars?: boolean } = {},
  ): Promise<{ name: string; entries: ArchiveEntry[] }> {
    return this.#as(userId, async (tx) => {
      let name = 'Photos.zip';
      let where;
      let albumOrder: string[] | null = null;
      if ('albumId' in scope) {
        await authorize(tx, 'download', albumRef(scope.albumId));
        const [album] = await tx
          .select()
          .from(schema.albums)
          .where(eq(schema.albums.id, scope.albumId));
        if (!album) throw notFound();
        name = `${album.title.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'Album'}.zip`;
        const order = await tx
          .select({ id: schema.albumItems.assetId })
          .from(schema.albumItems)
          .innerJoin(schema.assets, eq(schema.assets.id, schema.albumItems.assetId))
          .where(eq(schema.albumItems.albumId, scope.albumId))
          .orderBy(asc(schema.albumItems.position), asc(schema.assets.sortAt));
        albumOrder = order.map((r) => r.id);
        where = albumOrder.length ? inArray(schema.assets.id, albumOrder) : sql`false`;
      } else if ('spaceId' in scope) {
        await authorize(tx, 'download', { type: 'authz.space', id: scope.spaceId });
        where = eq(schema.assets.spaceId, scope.spaceId);
        name = 'Photo library.zip';
      } else {
        if (scope.assetIds.length > MAX_EXPORT)
          throw invalid(`At most ${MAX_EXPORT} items at once`);
        where = scope.assetIds.length ? inArray(schema.assets.id, scope.assetIds) : sql`false`;
      }
      const assets = await tx
        .select()
        .from(schema.assets)
        .where(and(where, isNull(schema.assets.trashedAt)))
        .orderBy(asc(schema.assets.sortAt), asc(schema.assets.id))
        .limit(MAX_EXPORT + 1);
      if (assets.length > MAX_EXPORT) throw invalid(`At most ${MAX_EXPORT} items in one download`);
      if ('assetIds' in scope && assets.length < new Set(scope.assetIds).size) throw notFound();
      if (albumOrder) {
        const rank = new Map(albumOrder.map((id, i) => [id, i]));
        assets.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
      }
      const ids = assets.map((a) => a.id);
      const byLibrary = 'spaceId' in scope;

      // What people added, for the sidecars.
      const tags = new Map<string, string[]>();
      const people = new Map<string, string[]>();
      if (options.sidecars && ids.length) {
        for (const r of await tx.execute<{ asset_id: string; name: string }>(sql`
          select at.asset_id, t.name from media.asset_tags at join media.tags t on t.id = at.tag_id
          where at.asset_id = any(${uuidArray(ids)}) order by lower(t.name)`))
          tags.set(r.asset_id, [...(tags.get(r.asset_id) ?? []), r.name]);
        for (const r of await tx.execute<{ asset_id: string; name: string }>(sql`
          select distinct f.asset_id, p.name from media.faces f join media.people p on p.id = f.person_id
          where f.asset_id = any(${uuidArray(ids)}) and p.name is not null and not p.hidden
          order by p.name`))
          people.set(r.asset_id, [...(people.get(r.asset_id) ?? []), r.name]);
      }

      const used = new Set<string>();
      const unique = (path: string) => {
        let candidate = path;
        for (
          let i = 2;
          used.has(candidate.toLowerCase()) || used.has(sidecarName(candidate).toLowerCase());
          i++
        )
          candidate = path.replace(/(\.[^./]+)?$/, (ext) => ` (${i})${ext}`);
        used.add(candidate.toLowerCase());
        used.add(sidecarName(candidate).toLowerCase());
        return candidate;
      };
      const pathOf = new Map<string, string>();
      const entries: ArchiveEntry[] = [];
      for (const a of assets) {
        const file = (a.originalName ?? `${a.id}.${a.mimeType.split('/')[1] ?? 'bin'}`).replace(
          /[\\/]+/g,
          '-',
        );
        const d = a.sortAt;
        const folder = byLibrary
          ? `${d.getUTCFullYear()}/${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}/`
          : '';
        const path = unique(folder + file);
        pathOf.set(a.id, path);
        const mtime = a.takenAt ?? a.createdAt;
        entries.push({
          path,
          blobKey: a.blobKey,
          storagePool: a.storagePool,
          size: a.sizeBytes,
          mtime,
        });
        const fields = {
          title: a.title,
          description: a.description,
          rating: a.rating,
          tags: tags.get(a.id) ?? [],
          people: people.get(a.id) ?? [],
        };
        if (options.sidecars && hasSidecarFields(fields)) {
          entries.push({ path: sidecarName(path), data: Buffer.from(buildXmp(fields)), mtime });
        }
      }

      if (byLibrary) {
        const albums = await tx
          .select({
            id: schema.albums.id,
            title: schema.albums.title,
            description: schema.albums.description,
          })
          .from(schema.albums)
          .where(eq(schema.albums.spaceId, scope.spaceId))
          .orderBy(asc(schema.albums.title));
        const items = ids.length
          ? await tx
              .select({ albumId: schema.albumItems.albumId, assetId: schema.albumItems.assetId })
              .from(schema.albumItems)
              .where(inArray(schema.albumItems.assetId, ids))
              .orderBy(asc(schema.albumItems.position))
          : [];
        const manifest = albums.map((al) => ({
          title: al.title,
          description: al.description,
          items: items.filter((i) => i.albumId === al.id).map((i) => pathOf.get(i.assetId)!),
        }));
        entries.push({
          path: 'albums.json',
          data: Buffer.from(
            JSON.stringify({ exportedAt: new Date().toISOString(), albums: manifest }, null, 2),
          ),
          mtime: new Date(),
        });
      }
      return { name, entries };
    });
  }

  /**
   * An album's originals as zip entries (CLOUD-26), named after the files
   * and in album order. For people and for album links.
   */
  async albumArchive(who: Viewer, albumId: string) {
    return this.#as(who, async (tx) => {
      await authorize(tx, 'download', albumRef(albumId));
      const [album] = await tx.select().from(schema.albums).where(eq(schema.albums.id, albumId));
      if (!album) throw notFound();
      const rows = await tx
        .select({ asset: schema.assets })
        .from(schema.albumItems)
        .innerJoin(schema.assets, eq(schema.assets.id, schema.albumItems.assetId))
        .where(and(eq(schema.albumItems.albumId, albumId), isNull(schema.assets.trashedAt)))
        .orderBy(asc(schema.albumItems.position), asc(schema.assets.sortAt), asc(schema.assets.id));
      return {
        album,
        name: `${album.title.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'Album'}.zip`,
        assets: rows.map((r) => r.asset),
      };
    });
  }

  async updateAlbum(
    userId: string,
    albumId: string,
    changes: {
      title?: string | undefined;
      description?: string | null | undefined;
      collectionId?: string | null | undefined;
      coverAssetId?: string | null | undefined;
    },
  ) {
    if (
      changes.title !== undefined &&
      (!changes.title.trim() || changes.title.length > TITLE_MAX)
    ) {
      throw invalid(`Album titles must be 1–${TITLE_MAX} characters`);
    }
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'edit', albumRef(albumId));
      if (changes.coverAssetId) {
        const [inAlbum] = await tx
          .select()
          .from(schema.albumItems)
          .where(
            and(
              eq(schema.albumItems.albumId, albumId),
              eq(schema.albumItems.assetId, changes.coverAssetId),
            ),
          );
        if (!inAlbum) throw invalid('The cover must be in the album');
      }
      const [album] = await tx
        .update(schema.albums)
        .set({
          ...(changes.title !== undefined && { title: changes.title.trim() }),
          ...(changes.description !== undefined && {
            description: changes.description?.trim() || null,
          }),
          ...(changes.collectionId !== undefined && { collectionId: changes.collectionId }),
          ...(changes.coverAssetId !== undefined && { coverAssetId: changes.coverAssetId }),
          updatedAt: new Date(),
        })
        .where(eq(schema.albums.id, albumId))
        .returning();
      if (!album) throw notFound();
      return album;
    });
  }

  /** Deletes the album only: its photos stay in the library. */
  async deleteAlbum(userId: string, albumId: string) {
    await this.#as(userId, async (tx) => {
      await authorize(tx, 'trash', albumRef(albumId));
      const deleted = await tx
        .delete(schema.albums)
        .where(eq(schema.albums.id, albumId))
        .returning();
      if (!deleted.length) throw forbidden('You can’t delete this album');
    });
  }

  async addToAlbum(userId: string, albumId: string, assetIds: string[]) {
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'edit', albumRef(albumId));
      const [album] = await tx.select().from(schema.albums).where(eq(schema.albums.id, albumId));
      if (!album) throw notFound();
      return this.#addItems(tx, album, assetIds, userId);
    });
  }

  async #addItems(tx: Tx, album: Album, assetIds: string[], userId: string) {
    const ids = [...new Set(assetIds)];
    if (ids.length > 1000) throw invalid('At most 1000 items at a time');
    const found = await tx
      .select({ id: schema.assets.id, spaceId: schema.assets.spaceId })
      .from(schema.assets)
      .where(and(inArray(schema.assets.id, ids), isNull(schema.assets.trashedAt)));
    if (found.length !== ids.length) throw notFound();
    // Albums hold items from their own library, so sharing an album never
    // reaches into someone else's space.
    if (found.some((a) => a.spaceId !== album.spaceId)) {
      throw invalid('Albums can only hold photos and videos from their own library');
    }
    const [{ max } = { max: -1 }] = await tx.execute<{ max: number }>(
      sql`select coalesce(max(position), -1)::int as max from media.album_items where album_id = ${album.id}::uuid`,
    );
    const added = await tx
      .insert(schema.albumItems)
      .values(
        ids.map((assetId, i) => ({
          albumId: album.id,
          assetId,
          position: max + 1 + i,
          addedBy: userId,
        })),
      )
      .onConflictDoNothing()
      .returning();
    await tx
      .update(schema.albums)
      .set({ updatedAt: new Date() })
      .where(eq(schema.albums.id, album.id));
    return added.length;
  }

  // ---------------------------------------------------------------- duplicates

  /**
   * Near-duplicates in a library (CLOUD-26): groups of pictures whose
   * fingerprints differ in only a few bits, best version first (most pixels,
   * then largest file, then highest rated). Pairs marked "not duplicates"
   * aren't grouped again.
   */
  async duplicates(userId: string, spaceId: string, limit = 200) {
    return this.#as(userId, async (tx) => {
      const role = await authorize(tx, 'view', { type: 'authz.space', id: spaceId });
      const prints = await tx
        .select({ id: schema.assets.id, fingerprint: schema.assets.fingerprint })
        .from(schema.assets)
        .where(
          and(
            eq(schema.assets.spaceId, spaceId),
            isNull(schema.assets.trashedAt),
            isNotNull(schema.assets.fingerprint),
          ),
        );
      const dismissed = new Set(
        (
          await tx
            .select({ a: schema.notDuplicates.assetA, b: schema.notDuplicates.assetB })
            .from(schema.notDuplicates)
            .where(eq(schema.notDuplicates.spaceId, spaceId))
        ).map((r) => pairKey(r.a, r.b)),
      );
      const groups = similarGroups(
        prints.map((p) => ({ id: p.id, fingerprint: p.fingerprint! })),
        { notDuplicates: dismissed },
      ).slice(0, limit);
      const [{ pending } = { pending: 0 }] = await tx.execute<{ pending: number }>(sql`
        select count(*)::int as pending from media.assets a
        where a.space_id = ${spaceId}::uuid and a.trashed_at is null and a.fingerprint is null`);
      const ids = groups.flat();
      const rows = ids.length
        ? await tx
            .select({
              asset: schema.assets,
              favorite: sql<boolean>`${schema.favorites.userId} is not null`,
              renditions: renditionsOf,
            })
            .from(schema.assets)
            .leftJoin(
              schema.favorites,
              and(
                eq(schema.favorites.assetId, schema.assets.id),
                eq(schema.favorites.userId, userId),
              ),
            )
            .where(inArray(schema.assets.id, ids))
        : [];
      const byId = new Map(rows.map((r) => [r.asset.id, r]));
      const quality = (id: string) => {
        const a = byId.get(id)!.asset;
        return [(a.width ?? 0) * (a.height ?? 0), a.sizeBytes, a.rating] as const;
      };
      return {
        canEdit: role === 'owner' || role === 'editor',
        /** Items without a fingerprint yet (older items until scanned). */
        pending,
        groups: groups.map((g) => {
          const sorted = [...g].sort((x, y) => {
            const [px, sx, rx] = quality(x);
            const [py, sy, ry] = quality(y);
            return py - px || sy - sx || ry - rx;
          });
          return sorted.map((id) => {
            const r = byId.get(id)!;
            return { ...summary(r.asset, r.favorite, r.renditions), sizeBytes: r.asset.sizeBytes };
          });
        }),
      };
    });
  }

  /** "These aren't duplicates": remembered for every pair among them. */
  async markNotDuplicates(userId: string, assetIds: string[]) {
    const ids = [...new Set(assetIds)].sort();
    if (ids.length < 2 || ids.length > 50) throw invalid('Pick 2 to 50 items');
    await this.#as(userId, async (tx) => {
      for (const id of ids) await authorize(tx, 'edit', assetRef(id));
      const spaces = await tx
        .selectDistinct({ spaceId: schema.assets.spaceId })
        .from(schema.assets)
        .where(inArray(schema.assets.id, ids));
      if (spaces.length !== 1) throw invalid('Items are in different libraries');
      const pairs = ids.flatMap((a, i) =>
        ids.slice(i + 1).map((b) => ({ spaceId: spaces[0]!.spaceId, assetA: a, assetB: b })),
      );
      await tx.insert(schema.notDuplicates).values(pairs).onConflictDoNothing();
    });
  }

  /** Fingerprints the library's older items (rendered before fingerprints existed). */
  async scanFingerprints(userId: string, spaceId: string) {
    await this.#as(userId, async (tx) => {
      await authorize(tx, 'upload', { type: 'authz.space', id: spaceId });
      await publishEvent(tx, 'media.fingerprints.scan@v1', { spaceId }, { actorId: userId });
    });
  }

  /** The album of this library with this title (any case), made if there's none. */
  async #albumNamed(tx: Tx, spaceId: string, title: string, userId: string) {
    const clean = title.trim().slice(0, TITLE_MAX) || 'Imported';
    const [found] = await tx
      .select()
      .from(schema.albums)
      .where(
        and(
          eq(schema.albums.spaceId, spaceId),
          sql`lower(${schema.albums.title}) = lower(${clean})`,
        ),
      )
      .orderBy(asc(schema.albums.createdAt))
      .limit(1);
    if (found) return { album: found, created: false };
    const [album] = await tx
      .insert(schema.albums)
      .values({ spaceId, title: clean, createdBy: userId })
      .returning();
    return { album: album!, created: true };
  }

  /**
   * Puts items into albums by title (bulk import: one album per folder). An
   * album that already has the title is reused, and items already in it are
   * left alone, so importing the same folders again changes nothing.
   */
  async addToAlbumsByTitle(
    userId: string,
    spaceId: string,
    groups: { title: string; assetIds: string[] }[],
  ) {
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'upload', { type: 'authz.space', id: spaceId });
      return this.#fillAlbums(tx, spaceId, groups, userId);
    });
  }

  async #fillAlbums(
    tx: Tx,
    spaceId: string,
    groups: { title: string; assetIds: string[] }[],
    userId: string,
  ) {
    const out: { id: string; title: string; created: boolean; added: number }[] = [];
    for (const g of groups) {
      if (!g.assetIds.length) continue;
      const { album, created } = await this.#albumNamed(tx, spaceId, g.title, userId);
      let added = 0;
      for (let i = 0; i < g.assetIds.length; i += 1000)
        added += await this.#addItems(tx, album, g.assetIds.slice(i, i + 1000), userId);
      out.push({ id: album.id, title: album.title, created, added });
    }
    return out;
  }

  /**
   * "Add to Photos" from Files (CLOUD-26): an explicit import of files and
   * folders (everything inside) into a library. Nothing is copied: each new
   * item refers to the file's stored content, which stays until neither
   * Files nor Photos uses it. Pictures already in the library are skipped,
   * so importing again is harmless. XMP sidecars next to a picture are
   * attached to it; anything else is left out.
   */
  async importFromFiles(
    userId: string,
    input: { spaceId: string; nodeIds: string[]; albumPerFolder?: boolean },
  ) {
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'upload', { type: 'authz.space', id: input.spaceId });
      for (const id of input.nodeIds) await authorize(tx, 'download', { type: 'files.node', id });
      const rows = await tx.execute<{
        node_id: string;
        name: string;
        parent_id: string | null;
        version_id: string;
        blob_key: string;
        storage_pool: string;
        size_bytes: string;
        sha256: string;
        mime_type: string | null;
        modified_at: string;
      }>(sql`
        select n.id as node_id, n.name, n.parent_id, v.id as version_id, v.blob_key, v.storage_pool,
          v.size_bytes, v.sha256, v.mime_type, n.updated_at as modified_at
        from files.nodes n join files.versions v on v.id = n.current_version_id
        where n.kind = 'file' and n.trashed_at is null
          and (n.id = any(${uuidArray(input.nodeIds)}) or n.path && ${uuidArray(input.nodeIds)})
        order by n.name
        limit ${MAX_IMPORT + 1}`);
      if (rows.length > MAX_IMPORT) throw invalid(`At most ${MAX_IMPORT} files at a time`);

      const folderNames = new Map<string, string>();
      const parents = [...new Set(rows.map((r) => r.parent_id).filter((p): p is string => !!p))];
      if (parents.length) {
        for (const f of await tx
          .select({ id: schema.nodes.id, name: schema.nodes.name })
          .from(schema.nodes)
          .where(inArray(schema.nodes.id, parents)))
          folderNames.set(f.id, f.name);
      }

      const media = rows.filter((r) => mediaKind(r.mime_type, r.name));
      const sidecars = rows.filter((r) => /\.xmp$/i.test(r.name));
      const skipped = rows.length - media.length - sidecars.length;

      // Already in the library (same content): reuse, don't add again.
      const existing = new Map<string, string>();
      if (media.length) {
        for (const a of await tx
          .select({ id: schema.assets.id, sha256: schema.assets.sha256 })
          .from(schema.assets)
          .where(
            and(
              eq(schema.assets.spaceId, input.spaceId),
              isNull(schema.assets.trashedAt),
              inArray(schema.assets.sha256, [...new Set(media.map((m) => m.sha256))]),
            ),
          ))
          existing.set(a.sha256, a.id);
      }
      const fresh = media.filter(
        (m, i) => !existing.has(m.sha256) && media.findIndex((x) => x.sha256 === m.sha256) === i,
      );
      await assertQuota(
        tx,
        input.spaceId,
        fresh.reduce((sum, m) => sum + Number(m.size_bytes), 0),
        this.#defaultQuotaBytes,
      );

      const assetOf = new Map<string, string>(); // node id → asset id
      let added = 0;
      for (const m of media) {
        const have = existing.get(m.sha256);
        if (have) {
          assetOf.set(m.node_id, have);
          continue;
        }
        const [asset] = await tx
          .insert(schema.assets)
          .values({
            spaceId: input.spaceId,
            kind: mediaKind(m.mime_type, m.name)!,
            storagePool: m.storage_pool,
            blobKey: m.blob_key,
            sizeBytes: Number(m.size_bytes),
            sha256: m.sha256,
            mimeType: m.mime_type || 'application/octet-stream',
            originalName: m.name,
            fileModifiedAt: new Date(m.modified_at),
            sourceVersionId: m.version_id,
            createdBy: userId,
          })
          // Another "Add to Photos" running at the same time may have just added
          // the same picture: use that one instead of failing the whole request.
          .onConflictDoNothing({
            target: [schema.assets.spaceId, schema.assets.sha256],
            where: isNull(schema.assets.trashedAt),
          })
          .returning({ id: schema.assets.id });
        if (!asset) {
          const [other] = await tx
            .select({ id: schema.assets.id })
            .from(schema.assets)
            .where(
              and(
                eq(schema.assets.spaceId, input.spaceId),
                eq(schema.assets.sha256, m.sha256),
                isNull(schema.assets.trashedAt),
              ),
            );
          if (other) {
            existing.set(m.sha256, other.id);
            assetOf.set(m.node_id, other.id);
          }
          continue;
        }
        existing.set(m.sha256, asset.id);
        assetOf.set(m.node_id, asset.id);
        added++;
        await publishEvent(
          tx,
          'media.asset.created@v1',
          { assetId: asset.id, spaceId: input.spaceId, sourceVersionId: m.version_id },
          { actorId: userId },
        );
      }

      // Sidecars: attached to the picture with the same name in the same folder.
      let attached = 0;
      for (const x of sidecars) {
        const base = baseName(x.name).toLowerCase();
        const photo = media.find(
          (m) => m.parent_id === x.parent_id && baseName(m.name).toLowerCase() === base,
        );
        const assetId = photo && assetOf.get(photo.node_id);
        if (!assetId) continue;
        await tx
          .update(schema.assets)
          .set({ sidecarBlobKey: x.blob_key, updatedAt: new Date() })
          .where(eq(schema.assets.id, assetId));
        await publishEvent(
          tx,
          'media.metadata.refresh@v1',
          { assetId, reason: 'sidecar' },
          { actorId: userId },
        );
        attached++;
      }

      const albums = input.albumPerFolder
        ? await this.#fillAlbums(
            tx,
            input.spaceId,
            [...new Set(media.map((m) => m.parent_id))]
              .filter((p): p is string => !!p && folderNames.has(p))
              .map((p) => ({
                title: folderNames.get(p)!,
                assetIds: [
                  ...new Set(
                    media.filter((m) => m.parent_id === p).map((m) => assetOf.get(m.node_id)!),
                  ),
                ],
              })),
            userId,
          )
        : [];
      return {
        added,
        alreadyThere: media.length - added,
        sidecars: attached,
        skipped,
        albums,
      };
    });
  }

  async removeFromAlbum(userId: string, albumId: string, assetIds: string[]) {
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'edit', albumRef(albumId));
      const removed = await tx
        .delete(schema.albumItems)
        .where(
          and(eq(schema.albumItems.albumId, albumId), inArray(schema.albumItems.assetId, assetIds)),
        )
        .returning();
      await tx
        .update(schema.albums)
        .set({
          updatedAt: new Date(),
          // Removing the cover falls back to the first item.
          coverAssetId: sql`case when ${schema.albums.coverAssetId} = any(${uuidArray(assetIds)}) then null else ${schema.albums.coverAssetId} end`,
        })
        .where(eq(schema.albums.id, albumId));
      return removed.length;
    });
  }

  /** Sets the album's manual order: the given items first, in that order. */
  async reorderAlbum(userId: string, albumId: string, assetIds: string[]) {
    await this.#as(userId, async (tx) => {
      await authorize(tx, 'edit', albumRef(albumId));
      await tx.execute(sql`
        update media.album_items ai set position = o.pos - 1
        from unnest(${uuidArray(assetIds)}) with ordinality as o(asset_id, pos)
        where ai.album_id = ${albumId}::uuid and ai.asset_id = o.asset_id`);
      await tx
        .update(schema.albums)
        .set({ updatedAt: new Date() })
        .where(eq(schema.albums.id, albumId));
    });
  }

  // --------------------------------------------------------------- collections

  async listCollections(userId: string, spaceId?: string) {
    return this.#as(userId, (tx) =>
      tx
        .select()
        .from(schema.collections)
        .where(spaceId ? eq(schema.collections.spaceId, spaceId) : undefined)
        .orderBy(asc(schema.collections.title)),
    );
  }

  async createCollection(
    userId: string,
    input: { spaceId: string; title: string; description?: string | null | undefined },
  ) {
    const title = input.title.trim();
    if (!title || title.length > TITLE_MAX)
      throw invalid(`Collection titles must be 1–${TITLE_MAX} characters`);
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'upload', { type: 'authz.space', id: input.spaceId });
      const [c] = await tx
        .insert(schema.collections)
        .values({
          spaceId: input.spaceId,
          title,
          description: input.description?.trim() || null,
          createdBy: userId,
        })
        .returning();
      return c!;
    });
  }

  async updateCollection(
    userId: string,
    id: string,
    changes: { title?: string | undefined; description?: string | null | undefined },
  ) {
    return this.#as(userId, async (tx) => {
      const [c] = await tx
        .update(schema.collections)
        .set({
          ...(changes.title !== undefined && { title: changes.title.trim() }),
          ...(changes.description !== undefined && {
            description: changes.description?.trim() || null,
          }),
          updatedAt: new Date(),
        })
        .where(eq(schema.collections.id, id))
        .returning();
      if (!c) throw notFound(); // missing, or not editable for you (RLS)
      return c;
    });
  }

  /** Deletes the collection only: its albums stay, ungrouped. */
  async deleteCollection(userId: string, id: string) {
    await this.#as(userId, async (tx) => {
      const deleted = await tx
        .delete(schema.collections)
        .where(eq(schema.collections.id, id))
        .returning();
      if (!deleted.length) throw notFound();
    });
  }
}
