import type { Readable } from 'node:stream';
import { contentTypeFor } from './mime.ts';
import { StoragePools } from './pools.ts';
import {
  authorize,
  AuthzError,
  can,
  invalid,
  isUnsafeName,
  notFound,
  type ResourceRef,
} from '@keepbox/authz';
import {
  elevated,
  schema,
  withLink,
  withPrincipal,
  withSystem,
  type Database,
  type Tx,
} from '@keepbox/db';
import { publishEvent } from '@keepbox/queue';
import {
  IntegrityError,
  newBlobKey,
  type BlobStore,
  type ByteRange,
  type PutResult,
} from '@keepbox/storage';
import {
  assertQuota,
  limitUpload,
  spaceUsage,
  uploadAllowance,
  UploadTooLargeError,
} from './quota.ts';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';

export type FileNode = typeof schema.nodes.$inferSelect;
export type FileVersion = typeof schema.versions.$inferSelect;
/** A stored file in a zip download. */
export interface StoredArchiveEntry {
  path: string;
  blobKey: string;
  storagePool: string;
  size: number;
  mtime: Date;
}

export type ArchiveEntry =
  | StoredArchiveEntry
  /** Generated content (sidecars, manifests), held in memory. */
  | { path: string; data: Buffer; mtime: Date };

const MAX_ARCHIVE_ENTRIES = 50_000;

export type ListedNode = FileNode & {
  size: number | null;
  mimeType: string | null;
  /** The current version's SHA-256 (hex); set by folder listings. */
  sha256?: string | null;
  /** The current version's original modified time, else when the node last changed. */
  modifiedAt: Date;
};

/** Someone saved a newer version first (CLOUD-28). Maps to 409. */
export class StaleVersionError extends Error {
  override name = 'StaleVersionError';
  readonly statusCode = 409;
  constructor() {
    super('The file was changed by someone else');
  }
}

/** A conflict the user can act on (e.g. a name already taken). Maps to 409. */
/**
 * Who is acting: a signed-in user (their ID), a public share link, or the
 * system acting on behalf of a file-drop link (which may add files to a
 * folder it can't read).
 */
export type Actor =
  | string
  | { linkId: string }
  /** `viaLink`: system work done for a public file-drop link (recorded as the link's, CLOUD-49). */
  | { system: true; viaLink?: string };

/** A public share link, or system work done for one. */
const isLinkActor = (actor: Actor) =>
  typeof actor !== 'string' && ('linkId' in actor || actor.viaLink !== undefined);

/** The user to record as creator, if the actor is a user. */
export const userIdOf = (actor: Actor): string | null => (typeof actor === 'string' ? actor : null);

export class FileConflictError extends Error {
  override name = 'FileConflictError';
  readonly statusCode = 409;
}

/** Where a new item goes: a folder, or the root of a space. */
export interface Location {
  spaceId: string;
  parentId: string | null;
}

export interface UploadInput extends Location {
  name: string;
  body: Readable;
  contentType?: string;
  expectedSha256?: string;
  expectedSize?: number;
  /** What to do if a file with this name exists: add a version (default), pick a free name, or fail. */
  onConflict?: 'version' | 'rename' | 'fail';
  /** The file's modified time where it came from (kept as its "Modified"). */
  fileModifiedAt?: Date | null | undefined;
}

const MAX_NAME = 255;

/**
 * Checks and normalizes a file or folder name: 1–255 characters, not `.` or
 * `..`, no slashes, and no control or invisible formatting characters (see
 * `isUnsafeName`).
 */
export function validateName(name: string): string {
  const trimmed = name.normalize('NFC').trim();
  if (!trimmed || trimmed.length > MAX_NAME || isUnsafeName(trimmed)) {
    throw invalid(
      'Names must be 1–255 characters and can’t contain slashes, control characters or invisible formatting characters',
    );
  }
  return trimmed;
}

const nodeRef = (id: string): ResourceRef => ({ type: 'files.node', id });
const spaceRef = (id: string): ResourceRef => ({ type: 'authz.space', id });
const isUniqueViolation = (err: unknown) =>
  (err as { cause?: { code?: string } }).cause?.code === '23505' ||
  (err as { code?: string }).code === '23505';

/**
 * Files and folders (CLOUD-20). Every operation runs as the caller
 * (`withPrincipal`), is authorized against the permission matrix (ADR-0015),
 * and is backstopped by row-level security.
 *
 * - Content lives in immutable blobs recorded in `storage.blobs`. The folder
 *   tree is metadata only, so renames and moves never touch storage.
 * - Versions are never edited or overwritten. Restoring a version adds a new
 *   version that references the same blob, so history is never lost.
 * - Trash is reversible until purged. Permanent deletion is owner-only, and
 *   blobs are reclaimed later by garbage collection (see maintenance.ts).
 */
export class FilesService {
  readonly #db: Database;
  readonly #pools: StoragePools;
  /** Default per-space quota in bytes when a space has none set; 0 = unlimited. */
  readonly defaultQuotaBytes: number;
  /** The largest single upload in bytes; 0 = no limit beyond quota. */
  readonly maxUploadBytes: number;

  /**
   * `storage` is either the pool registry (CLOUD-38) or, for simple setups and
   * tests, a single blob store used as the built-in pool.
   */
  constructor(
    db: Database,
    storage: BlobStore | StoragePools,
    options: { defaultQuotaBytes?: number; maxUploadBytes?: number } = {},
  ) {
    this.#db = db;
    this.#pools = storage instanceof StoragePools ? storage : new StoragePools(db, storage);
    this.defaultQuotaBytes = options.defaultQuotaBytes ?? 0;
    this.maxUploadBytes = options.maxUploadBytes ?? 0;
  }

  /**
   * Checks a declared size against the installation's largest upload and
   * works out how many bytes the body may have before it's cut off.
   */
  async #allowance(tx: Tx, spaceId: string, expectedSize: number | undefined) {
    if (expectedSize !== undefined && this.maxUploadBytes > 0 && expectedSize > this.maxUploadBytes)
      throw new UploadTooLargeError(this.maxUploadBytes);
    return uploadAllowance(tx, spaceId, this.defaultQuotaBytes, this.maxUploadBytes);
  }

  /** Storage pools: where each blob lives and where new ones go. */
  get pools(): StoragePools {
    return this.#pools;
  }

  async usage(userId: string, spaceId: string) {
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'view', spaceRef(spaceId));
      return spaceUsage(tx, spaceId, this.defaultQuotaBytes);
    });
  }

  #as<T>(actor: Actor, fn: (tx: Tx) => Promise<T>) {
    if (typeof actor === 'string') return withPrincipal(this.#db, actor, fn);
    if ('linkId' in actor) return withLink(this.#db, actor.linkId, fn);
    const viaLink = actor.viaLink;
    if (!viaLink) return withSystem(this.#db, fn);
    return withSystem(this.#db, async (tx) => {
      await tx.execute(sql`select set_config('app.via_link', ${viaLink}, true)`);
      return fn(tx);
    });
  }

  /** Checks the caller may add items at `loc`, and that the destination is a live folder in that space. */
  async #authorizeDestination(tx: Tx, loc: Location) {
    if (loc.parentId === null) {
      await authorize(tx, 'upload', spaceRef(loc.spaceId));
      return;
    }
    await authorize(tx, 'upload', nodeRef(loc.parentId));
    const [parent] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, loc.parentId));
    if (!parent || parent.spaceId !== loc.spaceId) throw notFound();
    if (parent.kind !== 'folder') throw invalid('You can only add items to a folder');
    if (parent.trashedAt) throw invalid('That folder is in the trash');
  }

  async #liveSibling(tx: Tx, loc: Location, name: string): Promise<FileNode | undefined> {
    const [row] = await tx
      .select()
      .from(schema.nodes)
      .where(
        and(
          eq(schema.nodes.spaceId, loc.spaceId),
          loc.parentId ? eq(schema.nodes.parentId, loc.parentId) : isNull(schema.nodes.parentId),
          sql`lower(${schema.nodes.name}) = lower(${name})`,
          isNull(schema.nodes.trashedAt),
        ),
      );
    return row;
  }

  /** "report.pdf" → "report (1).pdf", "report (2).pdf"… */
  async #freeName(tx: Tx, loc: Location, name: string, label = ''): Promise<string> {
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    for (let i = 1; i < 1000; i++) {
      const candidate = `${stem} (${label}${label && i === 1 ? '' : i})${ext}`.replace(' ()', '');
      if (!(await this.#liveSibling(tx, loc, candidate))) return candidate;
    }
    throw new FileConflictError('Too many items with that name');
  }

  // ------------------------------------------------------------------ reading

  /** A folder's (or space root's) live children, folders first, with each file's current size and type. */
  async list(actor: Actor, loc: Location): Promise<ListedNode[]> {
    return this.#as(actor, async (tx) => {
      await authorize(tx, 'view', loc.parentId ? nodeRef(loc.parentId) : spaceRef(loc.spaceId));
      const rows = await tx
        .select({
          node: schema.nodes,
          size: schema.versions.sizeBytes,
          mimeType: schema.versions.mimeType,
          sha256: schema.versions.sha256,
          fileModifiedAt: schema.versions.fileModifiedAt,
        })
        .from(schema.nodes)
        .leftJoin(schema.versions, eq(schema.versions.id, schema.nodes.currentVersionId))
        .where(
          and(
            eq(schema.nodes.spaceId, loc.spaceId),
            loc.parentId ? eq(schema.nodes.parentId, loc.parentId) : isNull(schema.nodes.parentId),
            isNull(schema.nodes.trashedAt),
          ),
        )
        .orderBy(desc(sql`${schema.nodes.kind} = 'folder'`), asc(sql`lower(${schema.nodes.name})`));
      return rows.map((r) => ({
        ...r.node,
        size: r.size,
        mimeType: r.mimeType,
        sha256: r.sha256,
        modifiedAt: r.fileModifiedAt ?? r.node.updatedAt,
      }));
    });
  }

  /**
   * Recently changed files with these extensions that the caller can see, in
   * their spaces or shared with them, newest first (CLOUD-29: "Recent documents").
   */
  async recent(userId: string, extensions: string[], limit = 50): Promise<ListedNode[]> {
    const exts = extensions.filter((e) => /^[a-z0-9]{1,8}$/.test(e));
    if (!exts.length) return [];
    return this.#as(userId, async (tx) => {
      const rows = await tx
        .select({
          node: schema.nodes,
          size: schema.versions.sizeBytes,
          mimeType: schema.versions.mimeType,
          fileModifiedAt: schema.versions.fileModifiedAt,
        })
        .from(schema.nodes)
        .leftJoin(schema.versions, eq(schema.versions.id, schema.nodes.currentVersionId))
        .where(
          and(
            isNull(schema.nodes.trashedAt),
            eq(schema.nodes.kind, 'file'),
            sql`lower(${schema.nodes.name}) ~ ${`\\.(${exts.join('|')})$`}`,
          ),
        )
        .orderBy(desc(schema.nodes.updatedAt))
        .limit(Math.min(limit, 200));
      return rows.map((r) => ({
        ...r.node,
        size: r.size,
        mimeType: r.mimeType,
        modifiedAt: r.fileModifiedAt ?? r.node.updatedAt,
      }));
    });
  }

  /**
   * Files and folders whose name contains `query`, anywhere the caller can see
   * (their spaces and things shared with them), best matches first (CLOUD-54).
   */
  async search(
    userId: string,
    query: string,
    options: {
      spaceId?: string | undefined;
      kind?: 'file' | 'folder' | undefined;
      limit?: number;
    } = {},
  ): Promise<ListedNode[]> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    // LIKE wildcards in the query are literal characters.
    const escaped = q.replace(/[\\%_]/g, (c) => `\\${c}`);
    return this.#as(userId, async (tx) => {
      const rows = await tx
        .select({
          node: schema.nodes,
          size: schema.versions.sizeBytes,
          mimeType: schema.versions.mimeType,
          fileModifiedAt: schema.versions.fileModifiedAt,
        })
        .from(schema.nodes)
        .leftJoin(schema.versions, eq(schema.versions.id, schema.nodes.currentVersionId))
        .where(
          and(
            isNull(schema.nodes.trashedAt),
            sql`lower(${schema.nodes.name}) like ${`%${escaped}%`}`,
            options.spaceId ? eq(schema.nodes.spaceId, options.spaceId) : undefined,
            options.kind ? eq(schema.nodes.kind, options.kind) : undefined,
          ),
        )
        .orderBy(
          // Exact name, then names starting with it, then the rest; newest first within each.
          sql`case when lower(${schema.nodes.name}) = ${q} then 0 when lower(${schema.nodes.name}) like ${`${escaped}%`} then 1 else 2 end`,
          desc(schema.nodes.updatedAt),
        )
        .limit(Math.min(options.limit ?? 50, 200));
      return rows.map((r) => ({
        ...r.node,
        size: r.size,
        mimeType: r.mimeType,
        modifiedAt: r.fileModifiedAt ?? r.node.updatedAt,
      }));
    });
  }

  /**
   * Items shared directly with the caller or their groups that live outside
   * the caller's own spaces (the "Shared with me" view).
   */
  async sharedWithMe(userId: string): Promise<ListedNode[]> {
    return this.#as(userId, async (tx) => {
      const rows = await tx
        .select({
          node: schema.nodes,
          size: schema.versions.sizeBytes,
          mimeType: schema.versions.mimeType,
          fileModifiedAt: schema.versions.fileModifiedAt,
        })
        .from(schema.nodes)
        .leftJoin(schema.versions, eq(schema.versions.id, schema.nodes.currentVersionId))
        .where(
          and(
            isNull(schema.nodes.trashedAt),
            // The grants a caller can see are exactly the ones that apply to them (RLS).
            sql`${schema.nodes.id} in (
              select g.resource_id from authz.grants g
              where g.resource_type = 'files.node' and (g.expires_at is null or g.expires_at > now()))`,
            sql`${schema.nodes.spaceId} <> all (authz.my_space_ids('viewer'))`,
          ),
        )
        .orderBy(desc(sql`${schema.nodes.kind} = 'folder'`), asc(sql`lower(${schema.nodes.name})`));
      return rows.map((r) => ({
        ...r.node,
        size: r.size,
        mimeType: r.mimeType,
        modifiedAt: r.fileModifiedAt ?? r.node.updatedAt,
      }));
    });
  }

  async get(
    actor: Actor,
    nodeId: string,
  ): Promise<{
    node: FileNode;
    ancestors: Pick<FileNode, 'id' | 'name'>[];
    current: FileVersion | null;
  }> {
    return this.#as(actor, async (tx) => {
      await authorize(tx, 'view', nodeRef(nodeId));
      const [node] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      if (!node) throw notFound();
      // Public links never reach the trash (security review L2).
      if (node.trashedAt && isLinkActor(actor)) throw notFound();
      // Ancestors the caller can see (a folder shared on its own hides its parents).
      const ancestors = node.path.length
        ? await tx
            .select({ id: schema.nodes.id, name: schema.nodes.name })
            .from(schema.nodes)
            .where(inArray(schema.nodes.id, node.path))
        : [];
      ancestors.sort((a, b) => node.path.indexOf(a.id) - node.path.indexOf(b.id));
      const [current] = node.currentVersionId
        ? await tx
            .select()
            .from(schema.versions)
            .where(eq(schema.versions.id, node.currentVersionId))
        : [];
      return { node, ancestors, current: current ?? null };
    });
  }

  /**
   * Everything a zip download of `ids` contains: files, and for folders every
   * live file inside them, with paths relative to the selection. Only what the
   * actor can download is included (row-level security applies throughout).
   */
  async archiveEntries(
    actor: Actor,
    ids: string[],
  ): Promise<{ name: string; entries: StoredArchiveEntry[] }> {
    return this.#as(actor, async (tx) => {
      const entries: StoredArchiveEntry[] = [];
      const roots: FileNode[] = [];
      for (const id of ids) {
        await authorize(tx, 'download', nodeRef(id));
        const [node] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, id));
        if (!node || node.trashedAt) throw notFound();
        roots.push(node);
      }
      for (const root of roots) {
        const rows = await tx
          .select({ node: schema.nodes, version: schema.versions })
          .from(schema.nodes)
          .leftJoin(schema.versions, eq(schema.versions.id, schema.nodes.currentVersionId))
          .where(
            and(
              sql`(${schema.nodes.id} = ${root.id} or ${root.id}::uuid = any(${schema.nodes.path}))`,
              isNull(schema.nodes.trashedAt),
            ),
          );
        const names = new Map(rows.map((r) => [r.node.id, r.node.name]));
        for (const { node, version } of rows) {
          if (node.kind !== 'file' || !version) continue;
          const below = node.path.slice(node.path.indexOf(root.id) + 1);
          const folders =
            node.id === root.id ? [] : [root.name, ...below.map((id) => names.get(id) ?? '_')];
          entries.push({
            path: [...folders, node.name].join('/'),
            blobKey: version.blobKey,
            storagePool: version.storagePool,
            size: version.sizeBytes,
            mtime: node.updatedAt,
          });
          if (entries.length > MAX_ARCHIVE_ENTRIES)
            throw invalid(`Too many files for one download (over ${MAX_ARCHIVE_ENTRIES})`);
        }
      }
      const name =
        roots.length === 1
          ? `${roots[0]!.name.replace(/\.[^.]+$/, '') || 'download'}.zip`
          : 'download.zip';
      return { name, entries };
    });
  }

  async versions(actor: Actor, nodeId: string): Promise<FileVersion[]> {
    return this.#as(actor, async (tx) => {
      await authorize(tx, 'view', nodeRef(nodeId));
      return tx
        .select()
        .from(schema.versions)
        .where(eq(schema.versions.nodeId, nodeId))
        .orderBy(desc(schema.versions.versionNumber));
    });
  }

  /** Opens a file's content (current or a specific version), optionally a byte range. */
  async openContent(
    actor: Actor,
    nodeId: string,
    options: { versionId?: string; range?: ByteRange } = {},
  ) {
    const version = await this.#as(actor, async (tx) => {
      await authorize(tx, 'download', nodeRef(nodeId));
      const [node] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      if (!node || node.kind !== 'file') throw notFound();
      // A file trashed inside a shared folder is no longer shared, even by its ID
      // (security review L2). People keep opening their own trash.
      if (node.trashedAt && isLinkActor(actor)) throw notFound();
      const versionId = options.versionId ?? node.currentVersionId;
      if (!versionId) throw notFound();
      const [v] = await tx
        .select()
        .from(schema.versions)
        .where(and(eq(schema.versions.id, versionId), eq(schema.versions.nodeId, nodeId)));
      if (!v) throw notFound();
      return { node, version: v };
    });
    const store = await this.#pools.store(version.version.storagePool);
    const stream = await store.get(version.version.blobKey, options.range);
    return { ...version, stream };
  }

  // ------------------------------------------------------------------ writing

  async createFolder(actor: Actor, loc: Location, rawName: string): Promise<FileNode> {
    const name = validateName(rawName);
    return this.#as(actor, async (tx) => {
      await this.#authorizeDestination(tx, loc);
      if (await this.#liveSibling(tx, loc, name))
        throw new FileConflictError(`“${name}” already exists here`);
      const [folder] = await tx
        .insert(schema.nodes)
        .values({
          spaceId: loc.spaceId,
          parentId: loc.parentId,
          kind: 'folder',
          name,
          createdBy: userIdOf(actor),
        })
        .returning();
      return folder!;
    });
  }

  /**
   * Uploads a file or a new version of an existing one. Access is checked
   * before streaming and again when committing, since permissions may change
   * during a long upload. If anything fails after the bytes are stored, the
   * object is removed, so nothing unreferenced is left behind.
   */
  async upload(
    actor: Actor,
    input: UploadInput,
  ): Promise<{ node: FileNode; version: FileVersion; created: boolean }> {
    const name = validateName(input.name);
    const { pool, allowance } = await this.#as(actor, async (tx) => {
      await this.#authorizeDestination(tx, input);
      // Fail fast when the size is known up front; the commit re-checks under a lock.
      if (input.expectedSize !== undefined) {
        await assertQuota(tx, input.spaceId, input.expectedSize, this.defaultQuotaBytes);
      }
      return {
        pool: await this.#pools.writePool(tx, input.spaceId),
        allowance: await this.#allowance(tx, input.spaceId, input.expectedSize),
      };
    });

    const store = await this.#pools.store(pool);
    const key = newBlobKey();
    let stored;
    try {
      // Cut off a body (chunked, so of unknown length) that outgrows the quota or upload limit.
      stored = await store.put(key, limitUpload(input.body, allowance), {
        ...(input.contentType && { contentType: input.contentType }),
        ...(input.expectedSha256 && { expectedSha256: input.expectedSha256 }),
        ...(input.expectedSize !== undefined && { expectedSize: input.expectedSize }),
      });
    } catch (err) {
      if (err instanceof IntegrityError) throw invalid(`Upload rejected: ${err.message}`);
      throw err;
    }

    try {
      return await this.#as(actor, (tx) =>
        this.commitBlob(tx, actor, { ...input, name }, { ...stored, pool }),
      );
    } catch (err) {
      await store.delete(key).catch(() => {});
      throw err;
    }
  }

  /**
   * Records an already-stored, verified blob as a new file or a new version,
   * in the caller's transaction: re-authorizes, enforces quota, writes the
   * ledger, node and version, and publishes `files.version.created`. Used by
   * simple uploads and by resumable upload sessions alike. The caller must
   * delete the blob if this throws.
   */
  async commitBlob(
    tx: Tx,
    actor: Actor,
    input: Location & {
      name: string;
      contentType?: string | undefined;
      onConflict?: UploadInput['onConflict'];
      fileModifiedAt?: Date | null | undefined;
    },
    stored: PutResult & { pool: string },
    options: { excludeSessionId?: string } = {},
  ): Promise<{ node: FileNode; version: FileVersion; created: boolean }> {
    const name = validateName(input.name);
    try {
      await this.#authorizeDestination(tx, input);
      await assertQuota(tx, input.spaceId, stored.size, this.defaultQuotaBytes, options);
      await elevated(tx, () =>
        tx.insert(schema.blobs).values({
          key: stored.key,
          storagePool: stored.pool,
          sizeBytes: stored.size,
          sha256: stored.sha256,
          contentType: contentTypeFor(input.contentType, input.name),
        }),
      );

      let node = await this.#liveSibling(tx, input, name);
      let created = false;
      if (node && (node.kind === 'folder' || input.onConflict === 'fail')) {
        throw new FileConflictError(`“${name}” already exists here`);
      }
      // "rename" keeps the name if it's free and only picks "name (1)" on a clash.
      const clash = node !== undefined;
      if (node && input.onConflict === 'rename') node = undefined;
      if (node) {
        await authorize(tx, 'edit', nodeRef(node.id));
      } else {
        const finalName =
          clash && input.onConflict === 'rename' ? await this.#freeName(tx, input, name) : name;
        [node] = await tx
          .insert(schema.nodes)
          .values({
            spaceId: input.spaceId,
            parentId: input.parentId,
            kind: 'file',
            name: finalName,
            createdBy: userIdOf(actor),
          })
          .returning();
        created = true;
      }

      const version = await this.#addVersion(tx, node!.id, userIdOf(actor), {
        blobKey: stored.key,
        storagePool: stored.pool,
        sizeBytes: stored.size,
        sha256: stored.sha256,
        mimeType: contentTypeFor(input.contentType, name),
        fileModifiedAt: input.fileModifiedAt ?? null,
      });
      await publishEvent(
        tx,
        'files.version.created@v1',
        {
          versionId: version.id,
          nodeId: node!.id,
          spaceId: input.spaceId,
          mimeType: version.mimeType,
        },
        { actorId: userIdOf(actor) },
      );
      const [fresh] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, node!.id));
      return { node: fresh!, version, created };
    } catch (err) {
      if (isUniqueViolation(err)) throw new FileConflictError(`“${name}” already exists here`);
      throw err;
    }
  }

  /**
   * Saves new content into an existing file as its next version (the office
   * server's save, CLOUD-28). With `expectedVersionId`, the save is refused
   * if someone else saved in between (`StaleVersionError`), so nothing is
   * silently overwritten.
   */
  async saveVersion(
    actor: Actor,
    nodeId: string,
    body: Readable,
    options: {
      contentType?: string | null;
      expectedVersionId?: string;
      expectedSize?: number;
    } = {},
  ): Promise<{ node: FileNode; version: FileVersion }> {
    const { pool, allowance } = await this.#as(actor, async (tx) => {
      await authorize(tx, 'edit', nodeRef(nodeId));
      const [node] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      if (!node || node.kind !== 'file' || node.trashedAt) throw notFound();
      if (options.expectedSize !== undefined) {
        await assertQuota(tx, node.spaceId, options.expectedSize, this.defaultQuotaBytes);
      }
      return {
        pool: await this.#pools.writePool(tx, node.spaceId),
        allowance: await this.#allowance(tx, node.spaceId, options.expectedSize),
      };
    });
    const store = await this.#pools.store(pool);
    const key = newBlobKey();
    const stored = await store.put(key, limitUpload(body, allowance), {
      ...(options.expectedSize !== undefined && { expectedSize: options.expectedSize }),
    });
    try {
      return await this.#as(actor, async (tx) => {
        await authorize(tx, 'edit', nodeRef(nodeId));
        // Lock the row so two saves can't both pass the version check.
        const [node] = await tx
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.id, nodeId))
          .for('update');
        if (!node || node.kind !== 'file' || node.trashedAt) throw notFound();
        if (options.expectedVersionId && node.currentVersionId !== options.expectedVersionId) {
          throw new StaleVersionError();
        }
        const [current] = node.currentVersionId
          ? await tx
              .select()
              .from(schema.versions)
              .where(eq(schema.versions.id, node.currentVersionId))
          : [];
        await assertQuota(tx, node.spaceId, stored.size, this.defaultQuotaBytes);
        await elevated(tx, () =>
          tx.insert(schema.blobs).values({
            key: stored.key,
            storagePool: pool,
            sizeBytes: stored.size,
            sha256: stored.sha256,
            contentType: contentTypeFor(options.contentType ?? current?.mimeType, node.name),
          }),
        );
        const version = await this.#addVersion(tx, node.id, userIdOf(actor), {
          blobKey: stored.key,
          storagePool: pool,
          sizeBytes: stored.size,
          sha256: stored.sha256,
          mimeType: contentTypeFor(options.contentType ?? current?.mimeType, node.name),
        });
        await publishEvent(
          tx,
          'files.version.created@v1',
          {
            versionId: version.id,
            nodeId: node.id,
            spaceId: node.spaceId,
            mimeType: version.mimeType,
          },
          { actorId: userIdOf(actor) },
        );
        const [fresh] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, node.id));
        return { node: fresh!, version };
      });
    } catch (err) {
      await store.delete(key).catch(() => {});
      throw err;
    }
  }

  /** Validates an upload destination before any bytes are sent (used by upload sessions). */
  async prepareUpload(
    tx: Tx,
    input: Location & { name: string; size: number; onConflict?: UploadInput['onConflict'] },
  ) {
    const name = validateName(input.name);
    await this.#authorizeDestination(tx, input);
    if (input.onConflict === 'fail' && (await this.#liveSibling(tx, input, name))) {
      throw new FileConflictError(`“${name}” already exists here`);
    }
    await assertQuota(tx, input.spaceId, input.size, this.defaultQuotaBytes);
    return name;
  }

  async #addVersion(
    tx: Tx,
    nodeId: string,
    userId: string | null,
    content: {
      blobKey: string;
      storagePool: string;
      sizeBytes: number;
      sha256: string;
      mimeType: string | null;
      restoredFromId?: string;
      fileModifiedAt?: Date | null;
    },
  ): Promise<FileVersion> {
    const [version] = await tx
      .insert(schema.versions)
      .values({ nodeId, createdBy: userId, ...content })
      .returning();
    await tx
      .update(schema.nodes)
      .set({ currentVersionId: version!.id, updatedAt: new Date() })
      .where(eq(schema.nodes.id, nodeId));
    return version!;
  }

  /**
   * Makes an earlier version current again by adding a new version with the
   * same content. Every existing version stays exactly as it was.
   */
  async restoreVersion(userId: string, nodeId: string, versionId: string): Promise<FileVersion> {
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'edit', nodeRef(nodeId));
      const [old] = await tx
        .select()
        .from(schema.versions)
        .where(and(eq(schema.versions.id, versionId), eq(schema.versions.nodeId, nodeId)));
      if (!old) throw notFound();
      return this.#addVersion(tx, nodeId, userId, {
        blobKey: old.blobKey,
        storagePool: old.storagePool,
        sizeBytes: old.sizeBytes,
        sha256: old.sha256,
        mimeType: old.mimeType,
        restoredFromId: old.id,
      });
    });
  }

  async rename(userId: string, nodeId: string, rawName: string): Promise<FileNode> {
    const name = validateName(rawName);
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'rename', nodeRef(nodeId));
      const [node] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      if (!node || node.trashedAt) throw notFound();
      const clash = await this.#liveSibling(tx, node, name);
      if (clash && clash.id !== nodeId)
        throw new FileConflictError(`“${name}” already exists here`);
      const [updated] = await tx
        .update(schema.nodes)
        .set({ name, updatedAt: new Date() })
        .where(eq(schema.nodes.id, nodeId))
        .returning();
      return updated!;
    });
  }

  /** Moves within the same space. Moving between spaces is copy + delete (see ADR-0013). */
  async move(userId: string, nodeId: string, parentId: string | null): Promise<FileNode> {
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'move', nodeRef(nodeId));
      const [node] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      if (!node || node.trashedAt) throw notFound();
      const dest = { spaceId: node.spaceId, parentId };
      await this.#authorizeDestination(tx, dest);
      if (parentId === nodeId || (parentId && (await this.#isDescendant(tx, parentId, nodeId)))) {
        throw invalid('A folder can’t be moved into itself');
      }
      if (await this.#liveSibling(tx, dest, node.name)) {
        throw new FileConflictError(`“${node.name}” already exists there`);
      }
      const [moved] = await tx
        .update(schema.nodes)
        .set({ parentId, updatedAt: new Date() })
        .where(eq(schema.nodes.id, nodeId))
        .returning();
      return moved!;
    });
  }

  async #isDescendant(tx: Tx, candidate: string, ancestor: string) {
    const [row] = await tx
      .select({ path: schema.nodes.path })
      .from(schema.nodes)
      .where(eq(schema.nodes.id, candidate));
    return row?.path.includes(ancestor) ?? false;
  }

  // -------------------------------------------------------------------- trash

  /** Moves an item (and everything inside a folder) to the trash. */
  async trash(userId: string, nodeId: string): Promise<void> {
    await this.#as(userId, async (tx) => {
      await authorize(tx, 'trash', nodeRef(nodeId));
      const [node] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      if (!node) throw notFound();
      if (node.trashedAt) throw invalid('Already in the trash');
      await tx
        .update(schema.nodes)
        .set({ trashedAt: new Date(), trashedBy: userId, trashRootId: nodeId })
        .where(
          and(
            sql`(${schema.nodes.id} = ${nodeId} or ${nodeId}::uuid = any(${schema.nodes.path}))`,
            isNull(schema.nodes.trashedAt),
          ),
        );
    });
  }

  /** Items the caller trashed or can see in a space's trash (top-level items only). */
  async listTrash(userId: string, spaceId: string): Promise<FileNode[]> {
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'view', spaceRef(spaceId)).catch((err: unknown) => {
        // People with access to individual items (not the space) still see their own trash.
        if (!(err instanceof AuthzError)) throw err;
      });
      return tx
        .select()
        .from(schema.nodes)
        .where(
          and(
            eq(schema.nodes.spaceId, spaceId),
            sql`${schema.nodes.trashRootId} = ${schema.nodes.id}`,
          ),
        )
        .orderBy(desc(schema.nodes.trashedAt));
    });
  }

  /**
   * Restores a trashed item with everything that was trashed along with it.
   * If its folder is gone it returns to the space root, and a name now taken
   * gets " (restored)" added. Nothing is overwritten.
   */
  async restore(userId: string, nodeId: string): Promise<FileNode> {
    return this.#as(userId, async (tx) => {
      await authorize(tx, 'restore', nodeRef(nodeId));
      const [node] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      if (!node) throw notFound();
      if (node.trashRootId !== node.id)
        throw invalid('Only items you put in the trash can be restored');

      let parentId = node.parentId;
      if (parentId) {
        const [parent] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, parentId));
        if (!parent || parent.trashedAt) {
          // Back to the space root, but only for people who may add items there
          // (someone with access to just this item may not; security review L5).
          if (!(await can(tx, 'upload', spaceRef(node.spaceId))))
            throw invalid('Its folder is gone or in the trash. Restore the folder first.');
          parentId = null;
        }
      }
      const loc = { spaceId: node.spaceId, parentId };
      const name = (await this.#liveSibling(tx, loc, node.name))
        ? await this.#freeName(tx, loc, node.name, 'restored')
        : node.name;
      if (parentId !== node.parentId || name !== node.name) {
        await tx.update(schema.nodes).set({ parentId, name }).where(eq(schema.nodes.id, nodeId));
      }
      await tx
        .update(schema.nodes)
        .set({ trashedAt: null, trashedBy: null, trashRootId: null, updatedAt: new Date() })
        .where(eq(schema.nodes.trashRootId, nodeId));
      const [restored] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      return restored!;
    });
  }

  /**
   * Permanently deletes a trashed item and everything inside it. Owners only.
   * Blobs are reclaimed by garbage collection once nothing references them.
   */
  async deletePermanently(userId: string, nodeId: string): Promise<void> {
    await this.#as(userId, async (tx) => {
      await authorize(tx, 'delete_permanently', nodeRef(nodeId));
      const [node] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      if (!node) throw notFound();
      if (!node.trashedAt) throw invalid('Move it to the trash first');
      // Children cascade via parent_id, versions via node_id.
      await elevated(tx, () => tx.delete(schema.nodes).where(eq(schema.nodes.id, nodeId)));
    });
  }
}
