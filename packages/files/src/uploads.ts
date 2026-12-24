import type { Readable } from 'node:stream';
import type { StoragePools } from './pools.ts';
import { invalid, notFound } from '@keepbox/authz';
import { schema, withPrincipal, withSystem, type Database, type Tx } from '@keepbox/db';
import { IntegrityError, MAX_PARTS, newBlobKey, type PutResult } from '@keepbox/storage';
import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { FileNode, FilesService, FileVersion, Location, UploadInput } from './service.ts';
import { UploadTooLargeError } from './quota.ts';

export type UploadSession = typeof schema.uploadSessions.$inferSelect;

export interface CreateSessionInput extends Location {
  name: string;
  size: number;
  sha256?: string;
  contentType?: string;
  onConflict?: UploadInput['onConflict'];
  /** Files (default) or Photos (CLOUD-4). */
  target?: 'files' | 'media';
  /** Photos: the file's modified time on the uploading device. */
  fileModifiedAt?: Date | undefined;
}

/**
 * Where resumable uploads into Photos land (implemented by the media
 * library). Files doesn't depend on Photos: the library is handed in.
 */
export interface MediaImportTarget {
  prepareImport(
    tx: Tx,
    input: {
      spaceId: string;
      name: string;
      contentType?: string | undefined;
      size?: number | undefined;
    },
  ): Promise<{ name: string }>;
  commitImport(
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
    options?: { excludeSessionId?: string },
  ): Promise<{ status: 'added' | 'duplicate' | 'sidecar'; assetId: string }>;
}

export type CompletedUpload =
  | { target: 'files'; node: FileNode; version: FileVersion | null; created: boolean }
  | { target: 'media'; status: 'added' | 'duplicate' | 'sidecar'; assetId: string };

export interface SessionStatus {
  session: UploadSession;
  partCount: number;
  /** Part numbers the server already has, ascending. */
  received: number[];
  receivedBytes: number;
  /** The first part still missing, or null when everything has arrived. */
  nextPart: number | null;
}

const MiB = 1024 * 1024;
/** S3's single-object limit; also a sane ceiling for local storage. */
export const MAX_UPLOAD_BYTES = 5 * 1024 ** 4;
const DEFAULT_CHUNK = 8 * MiB;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Chunk size for a file: at least 8 MiB (S3 needs ≥ 5 MiB parts), grown in
 * whole MiB so even a 5 TiB file stays within S3's 10,000-part limit.
 */
export function chunkSizeFor(size: number, minimum = DEFAULT_CHUNK): number {
  const needed = Math.ceil(size / (MAX_PARTS - 1));
  return needed <= minimum ? minimum : Math.ceil(needed / MiB) * MiB;
}

export const partCountFor = (size: number, chunk: number) => Math.max(1, Math.ceil(size / chunk));

export const expectedPartSize = (
  s: Pick<UploadSession, 'sizeBytes' | 'chunkSize'>,
  part: number,
) => {
  const count = partCountFor(s.sizeBytes, s.chunkSize);
  return part < count ? s.chunkSize : s.sizeBytes - s.chunkSize * (count - 1);
};

/**
 * Resumable uploads (CLOUD-19).
 *
 * The client creates a session, then sends fixed-size parts (any order, any
 * number of retries), then completes. Sessions and received parts live in
 * Postgres and the bytes in storage-level multipart uploads, so an upload
 * survives dropped connections, browser reloads and API restarts. The client
 * asks for the session's status and sends only what's missing.
 *
 * - **Integrity:** every part is checked against its size and, if the client
 *   sends one, its SHA-256. The assembled file is checked against the size
 *   and the optional whole-file SHA-256 before anything is published.
 * - **Quota:** creating a session reserves its size under the per-space quota
 *   lock; the commit re-checks.
 * - **Cancellation and expiry:** cancelling discards every part. Sessions
 *   idle for 24 hours expire the same way (see `expireUploadSessions`).
 */
export class UploadSessions {
  readonly #db: Database;
  readonly #files: FilesService;
  readonly #pools: StoragePools;
  readonly #minChunk: number;
  #media: MediaImportTarget | null;

  constructor(
    db: Database,
    files: FilesService,
    options: { minChunkSize?: number; media?: MediaImportTarget } = {},
  ) {
    this.#db = db;
    this.#files = files;
    this.#pools = files.pools;
    this.#minChunk = options.minChunkSize ?? DEFAULT_CHUNK;
    this.#media = options.media ?? null;
  }

  /** Lets resumable uploads go into Photos (wired at startup). */
  setMediaTarget(media: MediaImportTarget) {
    this.#media = media;
  }

  /** Checks the destination: a file location, or a Photos library. */
  async #prepare(tx: Tx, input: CreateSessionInput): Promise<string> {
    if (input.target === 'media') {
      if (!this.#media) throw invalid('Photos uploads aren’t available');
      return (await this.#media.prepareImport(tx, input)).name;
    }
    return this.#files.prepareUpload(tx, input);
  }

  #as<T>(userId: string, fn: (tx: Tx) => Promise<T>) {
    return withPrincipal(this.#db, userId, fn);
  }

  async create(userId: string, input: CreateSessionInput): Promise<SessionStatus> {
    if (!Number.isSafeInteger(input.size) || input.size < 0 || input.size > MAX_UPLOAD_BYTES) {
      throw invalid('File size must be between 0 bytes and 5 TB');
    }
    if (this.#files.maxUploadBytes > 0 && input.size > this.#files.maxUploadBytes)
      throw new UploadTooLargeError(this.#files.maxUploadBytes);
    // Check permission, name and quota before allocating anything in storage.
    const pool = await this.#as(userId, async (tx) => {
      await this.#prepare(tx, input);
      return this.#pools.writePool(tx, input.spaceId);
    });
    const store = await this.#pools.store(pool);

    const chunkSize = chunkSizeFor(input.size, this.#minChunk);
    const blobKey = newBlobKey();
    const storageUploadId = await store.createMultipart(blobKey, {
      ...(input.contentType && { contentType: input.contentType }),
    });
    try {
      const session = await this.#as(userId, async (tx) => {
        // Same transaction as the reservation: check and reserve atomically.
        const name = await this.#prepare(tx, input);
        const [row] = await tx
          .insert(schema.uploadSessions)
          .values({
            userId,
            target: input.target ?? 'files',
            fileModifiedAt: input.fileModifiedAt ?? null,
            spaceId: input.spaceId,
            parentId: input.target === 'media' ? null : input.parentId,
            name,
            sizeBytes: input.size,
            chunkSize,
            expectedSha256: input.sha256?.toLowerCase() ?? null,
            contentType: input.contentType ?? null,
            onConflict: input.onConflict ?? 'version',
            blobKey,
            storagePool: pool,
            storageUploadId,
            expiresAt: new Date(Date.now() + SESSION_TTL_MS),
          })
          .returning();
        return row!;
      });
      return statusOf(session, []);
    } catch (err) {
      await store.abortMultipart(blobKey, storageUploadId).catch(() => {});
      throw err;
    }
  }

  async #load(tx: Tx, id: string, forUpdate = false): Promise<UploadSession> {
    const query = tx.select().from(schema.uploadSessions).where(eq(schema.uploadSessions.id, id));
    const [row] = forUpdate ? await query.for('update') : await query;
    if (!row) throw notFound(); // other users' sessions are invisible (RLS)
    return row;
  }

  async #parts(tx: Tx, id: string) {
    return tx
      .select()
      .from(schema.uploadParts)
      .where(eq(schema.uploadParts.sessionId, id))
      .orderBy(asc(schema.uploadParts.partNumber));
  }

  async status(userId: string, id: string): Promise<SessionStatus> {
    return this.#as(userId, async (tx) =>
      statusOf(await this.#load(tx, id), await this.#parts(tx, id)),
    );
  }

  /** The caller's unfinished uploads, so a client can offer to resume them. */
  async listActive(userId: string): Promise<UploadSession[]> {
    return this.#as(userId, (tx) =>
      tx
        .select()
        .from(schema.uploadSessions)
        .where(
          and(eq(schema.uploadSessions.userId, userId), eq(schema.uploadSessions.status, 'active')),
        )
        .orderBy(asc(schema.uploadSessions.createdAt)),
    );
  }

  /**
   * Stores one part. Re-sending a part replaces it, so clients can simply
   * retry on any error. A part that fails its checksum is rejected (and not
   * recorded), so the client can send it again.
   */
  async putPart(
    userId: string,
    id: string,
    partNumber: number,
    body: Readable,
    options: { size: number; sha256?: string },
  ): Promise<SessionStatus> {
    const session = await this.#as(userId, (tx) => this.#load(tx, id));
    assertActive(session);
    const count = partCountFor(session.sizeBytes, session.chunkSize);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > count) {
      throw invalid(`Part number must be between 1 and ${count}`);
    }
    const expected = expectedPartSize(session, partNumber);
    if (options.size !== expected) {
      throw invalid(`Part ${partNumber} must be exactly ${expected} bytes (got ${options.size})`);
    }

    let part;
    try {
      part = await (
        await this.#pools.store(session.storagePool)
      ).putPart(session.blobKey, session.storageUploadId, partNumber, body, {
        size: expected,
        ...(options.sha256 && { expectedSha256: options.sha256.toLowerCase() }),
      });
    } catch (err) {
      if (err instanceof IntegrityError)
        throw invalid(`Part ${partNumber} rejected: ${err.message}`);
      throw err;
    }

    return this.#as(userId, async (tx) => {
      const current = await this.#load(tx, id, true);
      assertActive(current);
      await tx
        .insert(schema.uploadParts)
        .values({
          sessionId: id,
          partNumber,
          sizeBytes: part.size,
          sha256: part.sha256,
          etag: part.etag,
        })
        .onConflictDoUpdate({
          target: [schema.uploadParts.sessionId, schema.uploadParts.partNumber],
          set: {
            sizeBytes: part.size,
            sha256: part.sha256,
            etag: part.etag,
            createdAt: new Date(),
          },
        });
      const [touched] = await tx
        .update(schema.uploadSessions)
        .set({ expiresAt: new Date(Date.now() + SESSION_TTL_MS), updatedAt: new Date() })
        .where(eq(schema.uploadSessions.id, id))
        .returning();
      return statusOf(touched!, await this.#parts(tx, id));
    });
  }

  /**
   * Assembles and verifies the file, then publishes it as a new file or
   * version. Completing an already-completed session returns its result again,
   * so a client that lost the response can safely retry.
   */
  async complete(userId: string, id: string): Promise<CompletedUpload> {
    const claimed = await this.#as(userId, async (tx) => {
      const session = await this.#load(tx, id, true);
      if (session.status === 'completed' && (session.resultNodeId || session.resultAssetId)) {
        return { done: session } as const;
      }
      assertActive(session);
      const parts = await this.#parts(tx, id);
      const status = statusOf(session, parts);
      if (status.nextPart !== null) {
        throw invalid(
          `Upload incomplete: ${status.partCount - status.received.length} part(s) missing, starting with part ${status.nextPart}`,
        );
      }
      await tx
        .update(schema.uploadSessions)
        .set({ status: 'completing', updatedAt: new Date() })
        .where(eq(schema.uploadSessions.id, id));
      return { session, parts } as const;
    });

    if ('done' in claimed) {
      if (claimed.done.resultAssetId) {
        return { target: 'media', status: 'added', assetId: claimed.done.resultAssetId };
      }
      const { node } = await this.#files.get(userId, claimed.done.resultNodeId!);
      return { target: 'files', node, version: null, created: false };
    }

    const { session, parts } = claimed;
    let stored: PutResult;
    try {
      stored = await (
        await this.#pools.store(session.storagePool)
      ).completeMultipart(
        session.blobKey,
        session.storageUploadId,
        parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })),
        {
          expectedSize: session.sizeBytes,
          ...(session.expectedSha256 && { expectedSha256: session.expectedSha256 }),
        },
      );
    } catch (err) {
      await this.#fail(userId, session, err);
      if (err instanceof IntegrityError) throw invalid(`Upload rejected: ${err.message}`);
      throw err;
    }

    if (session.target === 'media') return this.#completeMedia(userId, session, stored);

    try {
      return await this.#as(userId, async (tx) => {
        const result = await this.#files.commitBlob(
          tx,
          userId,
          {
            spaceId: session.spaceId,
            parentId: session.parentId,
            name: session.name,
            contentType: session.contentType ?? undefined,
            onConflict: session.onConflict,
            fileModifiedAt: session.fileModifiedAt,
          },
          { ...stored, pool: session.storagePool },
          { excludeSessionId: id },
        );
        await tx
          .update(schema.uploadSessions)
          .set({ status: 'completed', resultNodeId: result.node.id, updatedAt: new Date() })
          .where(eq(schema.uploadSessions.id, id));
        return { target: 'files' as const, ...result };
      });
    } catch (err) {
      await this.#pools
        .store(session.storagePool)
        .then((b) => b.delete(stored.key))
        .catch(() => {});
      await this.#fail(userId, session, err);
      throw err;
    }
  }

  /** Records an assembled Photos upload in the library (or recognises it as already there). */
  async #completeMedia(
    userId: string,
    session: UploadSession,
    stored: PutResult,
  ): Promise<CompletedUpload> {
    const removeObject = () =>
      this.#pools
        .store(session.storagePool)
        .then((b) => b.delete(stored.key))
        .catch(() => {});
    try {
      const result = await this.#as(userId, async (tx) => {
        const r = await this.#media!.commitImport(
          tx,
          userId,
          {
            spaceId: session.spaceId,
            name: session.name,
            contentType: session.contentType ?? undefined,
            fileModifiedAt: session.fileModifiedAt,
          },
          stored,
          session.storagePool,
          { excludeSessionId: session.id },
        );
        await tx
          .update(schema.uploadSessions)
          .set({ status: 'completed', resultAssetId: r.assetId, updatedAt: new Date() })
          .where(eq(schema.uploadSessions.id, session.id));
        return r;
      });
      if (result.status === 'duplicate') await removeObject();
      return { target: 'media', ...result };
    } catch (err) {
      await removeObject();
      await this.#fail(userId, session, err);
      throw err;
    }
  }

  async #fail(userId: string, session: UploadSession, err: unknown) {
    await this.#pools
      .store(session.storagePool)
      .then((b) => b.abortMultipart(session.blobKey, session.storageUploadId))
      .catch(() => {});
    await this.#as(userId, (tx) =>
      tx
        .update(schema.uploadSessions)
        .set({
          status: 'failed',
          error: String((err as Error).message ?? err).slice(0, 500),
          updatedAt: new Date(),
        })
        .where(eq(schema.uploadSessions.id, session.id)),
    );
  }

  /** Cancels an upload and discards everything received so far. */
  async cancel(userId: string, id: string): Promise<void> {
    const session = await this.#as(userId, async (tx) => {
      const row = await this.#load(tx, id, true);
      if (row.status !== 'active') throw invalid(`This upload is already ${row.status}`);
      await tx
        .update(schema.uploadSessions)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(eq(schema.uploadSessions.id, id));
      await tx.delete(schema.uploadParts).where(eq(schema.uploadParts.sessionId, id));
      return row;
    });
    await (
      await this.#pools.store(session.storagePool)
    ).abortMultipart(session.blobKey, session.storageUploadId);
  }
}

function assertActive(session: UploadSession) {
  if (session.status !== 'active') throw invalid(`This upload is ${session.status}`);
  if (session.expiresAt.getTime() <= Date.now())
    throw invalid('This upload has expired; please start again');
}

function statusOf(
  session: UploadSession,
  parts: { partNumber: number; sizeBytes: number }[],
): SessionStatus {
  const partCount = partCountFor(session.sizeBytes, session.chunkSize);
  const received = parts.map((p) => p.partNumber);
  const have = new Set(received);
  let nextPart: number | null = null;
  for (let i = 1; i <= partCount; i++) {
    if (!have.has(i)) {
      nextPart = i;
      break;
    }
  }
  return {
    session,
    partCount,
    received,
    receivedBytes: parts.reduce((sum, p) => sum + p.sizeBytes, 0),
    nextPart,
  };
}

/**
 * Maintenance: expires idle sessions (discarding their parts and releasing
 * their reserved quota), and fails sessions stuck mid-completion (a crash
 * between assembling and recording), removing any assembled object.
 */
export async function expireUploadSessions(db: Database, pools: StoragePools, now = new Date()) {
  const stale = await withSystem(db, (tx) =>
    tx
      .select()
      .from(schema.uploadSessions)
      .where(
        sql`(${schema.uploadSessions.status} = 'active' and ${schema.uploadSessions.expiresAt} < ${now.toISOString()}::timestamptz)
         or (${schema.uploadSessions.status} = 'completing' and ${schema.uploadSessions.updatedAt} < ${new Date(now.getTime() - 60 * 60 * 1000).toISOString()}::timestamptz)`,
      )
      .limit(500),
  );
  for (const s of stale) {
    const blobs = await pools.store(s.storagePool).catch(() => null);
    if (!blobs) continue; // pool unreachable or gone: retried on the next run
    await blobs.abortMultipart(s.blobKey, s.storageUploadId).catch(() => {});
    if (s.status === 'completing') {
      // Only delete the object if nothing recorded it (the ledger is the source of truth).
      const [known] = await withSystem(db, (tx) =>
        tx.select().from(schema.blobs).where(eq(schema.blobs.key, s.blobKey)),
      );
      if (!known) await blobs.delete(s.blobKey).catch(() => {});
    }
  }
  if (stale.length) {
    await withSystem(db, async (tx) => {
      const ids = stale.map((s) => s.id);
      await tx.delete(schema.uploadParts).where(inArray(schema.uploadParts.sessionId, ids));
      await tx
        .update(schema.uploadSessions)
        .set({
          status: sql`case when status = 'active' then 'expired' else 'failed' end`,
          updatedAt: now,
        })
        .where(inArray(schema.uploadSessions.id, ids));
    });
  }
  // Old finished sessions are just bookkeeping; drop them after a week.
  await withSystem(db, (tx) =>
    tx
      .delete(schema.uploadSessions)
      .where(
        and(
          inArray(schema.uploadSessions.status, ['completed', 'cancelled', 'expired', 'failed']),
          lt(schema.uploadSessions.updatedAt, new Date(now.getTime() - 7 * SESSION_TTL_MS)),
        ),
      ),
  );
  return stale.length;
}
