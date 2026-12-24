import { PassThrough, type Readable } from 'node:stream';
import { promisify } from 'node:util';
import { authorize } from '@keepbox/authz';
import { schema, withPrincipal, withSystem, type Database } from '@keepbox/db';
import { publishEvent } from '@keepbox/queue';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { spaceUsage } from './quota.ts';
import { FileConflictError, validateName, type FilesService } from './service.ts';

/**
 * "Extract here" for zip archives, on the server (CLOUD-51, ADR-0034). Limited
 * by the space's quota and, whatever the quota, by `ExtractLimits` (total size,
 * compression ratio, entry count, no overlapping entries): the archive is read
 * from storage in ranges, one entry at a time, never whole.
 */

export type ExtractJob = typeof schema.extractJobs.$inferSelect;

/** What the extractor logs through (the worker's logger). */
interface Logger {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
}

export interface ExtractLimits {
  /** More entries than this is refused (almost certainly not a real folder tree). */
  maxEntries: number;
  /** An entry that expands more than this many times its packed size… */
  maxRatio: number;
  /** …and to more than this is treated as a zip bomb (also the floor for `maxTotalRatio`). */
  ratioFloorBytes: number;
  /** The most an archive may expand to in all, whatever the quota (unlimited quotas included). */
  maxTotalBytes: number;
  /** An archive whose contents add up to more than this many times its own size is a zip bomb. */
  maxTotalRatio: number;
}

export const EXTRACT_LIMITS: ExtractLimits = {
  maxEntries: 250_000,
  maxRatio: 1_000,
  ratioFloorBytes: 100 * 1024 ** 2,
  maxTotalBytes: 50 * 1024 ** 3,
  maxTotalRatio: 100,
};

/** The smallest a zip local file header can be: entries' data can't start closer than this. */
const LOCAL_HEADER_BYTES = 30;

const BOMB = 'This archive expands to an implausible size (a “zip bomb”), so it wasn’t extracted.';

/** Clutter other systems put in archives: never extracted. */
const CLUTTER = /(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$|desktop\.ini$)/i;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

export class ExtractError extends Error {
  override name = 'ExtractError';
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** Whether a file looks like a zip archive (by name or type). */
export const isZip = (name: string, mimeType?: string | null) =>
  /\.zip$/i.test(name) ||
  mimeType === 'application/zip' ||
  mimeType === 'application/x-zip-compressed';

/** "Photos.zip" → "Photos". */
export const folderNameFor = (archive: string) =>
  archive.replace(/\.zip$/i, '').trim() || 'Extracted';

export class ArchiveExtractor {
  readonly #db: Database;
  readonly #files: FilesService;
  readonly #limits: ExtractLimits;

  constructor(db: Database, files: FilesService, limits: Partial<ExtractLimits> = {}) {
    this.#db = db;
    this.#files = files;
    this.#limits = { ...EXTRACT_LIMITS, ...limits };
  }

  /** Queues an extraction of a zip into a new folder beside it. */
  async create(userId: string, nodeId: string): Promise<ExtractJob> {
    return withPrincipal(this.#db, userId, async (tx) => {
      await authorize(tx, 'download', { type: 'files.node', id: nodeId });
      const [node] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      if (!node || node.kind !== 'file' || !node.currentVersionId || node.trashedAt)
        throw new ExtractError('Not Found', 404);
      // The new folder goes beside the archive: the person must be able to add files there.
      await authorize(
        tx,
        'upload',
        node.parentId
          ? { type: 'files.node', id: node.parentId }
          : { type: 'authz.space', id: node.spaceId },
      );
      const [version] = await tx
        .select()
        .from(schema.versions)
        .where(eq(schema.versions.id, node.currentVersionId));
      if (!isZip(node.name, version?.mimeType))
        throw new ExtractError('Only zip archives can be extracted');
      const [running] = await tx
        .select({ id: schema.extractJobs.id })
        .from(schema.extractJobs)
        .where(
          and(
            eq(schema.extractJobs.nodeId, nodeId),
            inArray(schema.extractJobs.status, ['queued', 'running']),
          ),
        );
      if (running) throw new ExtractError('This archive is already being extracted', 409);
      const [job] = await tx
        .insert(schema.extractJobs)
        .values({
          userId,
          spaceId: node.spaceId,
          nodeId,
          versionId: node.currentVersionId,
          archiveName: node.name,
        })
        .returning();
      await publishEvent(tx, 'files.extract.requested@v1', { jobId: job!.id }, { actorId: userId });
      return job!;
    });
  }

  async get(userId: string, jobId: string): Promise<ExtractJob> {
    const [job] = await withPrincipal(this.#db, userId, (tx) =>
      tx.select().from(schema.extractJobs).where(eq(schema.extractJobs.id, jobId)),
    );
    if (!job) throw new ExtractError('Not Found', 404);
    return job;
  }

  /** Extractions still running, and ones finished in the last hour (to show their outcome). */
  async recent(userId: string): Promise<ExtractJob[]> {
    return withPrincipal(this.#db, userId, (tx) =>
      tx
        .select()
        .from(schema.extractJobs)
        .where(
          sql`${schema.extractJobs.status} in ('queued', 'running') or ${schema.extractJobs.updatedAt} > now() - interval '1 hour'`,
        )
        .orderBy(desc(schema.extractJobs.createdAt))
        .limit(20),
    );
  }

  async cancel(userId: string, jobId: string): Promise<void> {
    const rows = await withPrincipal(this.#db, userId, (tx) =>
      tx
        .update(schema.extractJobs)
        .set({ cancelRequested: 1, updatedAt: new Date() })
        .where(
          and(
            eq(schema.extractJobs.id, jobId),
            inArray(schema.extractJobs.status, ['queued', 'running']),
          ),
        )
        .returning({ id: schema.extractJobs.id }),
    );
    if (rows.length === 0) throw new ExtractError('That extraction already finished', 409);
  }

  /**
   * Does the work (the worker). Safe to run again after a crash: it picks up
   * after the last entry it finished.
   */
  async run(jobId: string, log: Logger): Promise<void> {
    const [job] = await withSystem(this.#db, (tx) =>
      tx.select().from(schema.extractJobs).where(eq(schema.extractJobs.id, jobId)),
    );
    if (!job || job.status === 'done' || job.status === 'failed' || job.status === 'cancelled')
      return;
    const update = (values: Partial<ExtractJob>) =>
      withSystem(this.#db, (tx) =>
        tx
          .update(schema.extractJobs)
          .set({ ...values, updatedAt: new Date() })
          .where(eq(schema.extractJobs.id, jobId))
          .returning({ cancel: schema.extractJobs.cancelRequested }),
      ).then((r) => (r[0]?.cancel ?? 0) > 0);

    if (job.cancelRequested) {
      await update({ status: 'cancelled' });
      return;
    }
    try {
      await update({ status: 'running', error: null });
      const reader = await this.#reader(job);

      // 1. Read the table of contents: refuse what can't or shouldn't be extracted, up front.
      const limits = this.#limits;
      let entries = 0;
      let bytes = 0;
      // Where each entry's local header starts, and the least room its header and data take.
      const spans: { start: number; length: number }[] = [];
      await forEachEntry(reader, (entry) => {
        entries++;
        if (entries > limits.maxEntries)
          throw new ExtractError(
            `This archive has more than ${limits.maxEntries.toLocaleString('en')} items`,
          );
        if (entry.isEncrypted())
          throw new ExtractError(
            'This archive is password-protected. Extract it on your computer, then upload the files.',
          );
        if (
          entry.uncompressedSize > limits.ratioFloorBytes &&
          entry.uncompressedSize > Math.max(1, entry.compressedSize) * limits.maxRatio
        )
          throw new ExtractError(BOMB);
        bytes += entry.uncompressedSize;
        if (bytes > limits.maxTotalBytes)
          throw new ExtractError(
            `This archive expands to more than ${formatBytes(limits.maxTotalBytes)}, the most that can be extracted here.`,
          );
        spans.push({
          start: entry.relativeOffsetOfLocalHeader,
          length: LOCAL_HEADER_BYTES + entry.compressedSize,
        });
        return Promise.resolve();
      });
      // The whole archive, however its entries are sized: real ones rarely pass 10:1.
      if (bytes > limits.ratioFloorBytes && bytes > Math.max(1, reader.size) * limits.maxTotalRatio)
        throw new ExtractError(BOMB);
      // Entries sharing compressed data (overlapping zip bombs expand one run many times).
      if (overlapping(spans)) throw new ExtractError(BOMB);
      const usage = await withSystem(this.#db, (tx) =>
        spaceUsage(tx, job.spaceId, this.#files.defaultQuotaBytes),
      );
      if (usage.quota !== null && usage.used + usage.reserved + bytes > usage.quota) {
        throw new ExtractError(
          `Not enough space: the contents need ${formatBytes(bytes)}, and ${formatBytes(Math.max(0, usage.quota - usage.used - usage.reserved))} is free.`,
        );
      }
      await update({ totalEntries: entries, totalBytes: bytes });

      // 2. The folder it all goes into, beside the archive.
      const [archive] = await withSystem(this.#db, (tx) =>
        tx.select().from(schema.nodes).where(eq(schema.nodes.id, job.nodeId)),
      );
      if (!archive) throw new ExtractError('The archive was deleted');
      const loc = { spaceId: job.spaceId, parentId: archive.parentId };
      const targetId =
        job.targetId ?? (await this.#newFolder(job.userId, loc, folderNameFor(job.archiveName)));
      if (!job.targetId) await update({ targetId });

      // 3. The entries, in order, resuming after the last one done.
      const folders = new Map<string, string>([['', targetId]]);
      const folderFor = async (path: string[]): Promise<string> => {
        let parent = targetId;
        for (let i = 0; i < path.length; i++) {
          const key = path
            .slice(0, i + 1)
            .join('/')
            .toLowerCase();
          const known = folders.get(key);
          if (known) {
            parent = known;
            continue;
          }
          parent = await this.#folder(
            job.userId,
            { spaceId: job.spaceId, parentId: parent },
            path[i]!,
          );
          folders.set(key, parent);
        }
        return parent;
      };

      let index = 0;
      let done = job.doneEntries;
      let doneBytes = job.doneBytes;
      let skipped = job.skipped;
      let lastReport = Date.now();
      let cancelled = false;
      await forEachEntry(reader, async (entry, open) => {
        if (cancelled) return;
        if (index++ < job.doneEntries) return; // finished in an earlier attempt
        const isDir = entry.fileName.endsWith('/');
        const parts = entry.fileName.split('/').filter(Boolean);
        const isLink = ((entry.externalFileAttributes >>> 16) & S_IFMT) === S_IFLNK;
        let names: string[] | null;
        try {
          names = parts.map((p) => validateName(p));
        } catch {
          names = null; // an unusable name: skipped
        }
        if (!names || names.length === 0 || CLUTTER.test(entry.fileName) || isLink) {
          skipped++;
        } else if (isDir) {
          await folderFor(names);
        } else {
          const parentId = await folderFor(names.slice(0, -1));
          const body = await open();
          await this.#files.upload(job.userId, {
            spaceId: job.spaceId,
            parentId,
            name: names.at(-1)!,
            body,
            expectedSize: entry.uncompressedSize,
            onConflict: 'rename',
          });
          doneBytes += entry.uncompressedSize;
        }
        done++;
        // Progress about twice a second (and the cancel check with it).
        if (Date.now() - lastReport > 500 || done === entries) {
          lastReport = Date.now();
          cancelled = await update({ doneEntries: done, doneBytes, skipped });
        }
      });
      await update({
        doneEntries: done,
        doneBytes,
        skipped,
        status: cancelled ? 'cancelled' : 'done',
      });
      log.info({ jobId, entries: done, bytes: doneBytes, skipped, cancelled }, 'archive extracted');
    } catch (err) {
      const message =
        err instanceof ExtractError
          ? err.message
          : /relative path|absolute path/i.test((err as Error).message)
            ? 'This archive contains unsafe paths (such as “../”), so it wasn’t extracted.'
            : /end of central directory|invalid|not a zip|signature/i.test((err as Error).message)
              ? 'This file isn’t a valid zip archive, or it’s damaged.'
              : `Extraction stopped: ${(err as Error).message}`.slice(0, 500);
      await update({ status: 'failed', error: message });
      log.warn({ jobId, err: (err as Error).message }, 'archive extraction failed');
    }
  }

  /** A folder for the archive's contents: "Photos", or "Photos (2)" if taken. */
  async #newFolder(
    userId: string,
    loc: { spaceId: string; parentId: string | null },
    base: string,
  ) {
    const name = validateName(base.slice(0, 240));
    for (let n = 1; n < 100; n++) {
      try {
        return (await this.#files.createFolder(userId, loc, n === 1 ? name : `${name} (${n})`)).id;
      } catch (err) {
        if (!(err instanceof FileConflictError)) throw err;
      }
    }
    throw new ExtractError('Couldn’t find a free folder name for the contents');
  }

  /** A folder inside the extraction (existing after a resumed attempt, or new). */
  async #folder(userId: string, loc: { spaceId: string; parentId: string }, name: string) {
    try {
      return (await this.#files.createFolder(userId, loc, name)).id;
    } catch (err) {
      if (!(err instanceof FileConflictError)) throw err;
      const existing = (await this.#files.list(userId, loc)).find(
        (n) => n.kind === 'folder' && n.name.toLowerCase() === name.toLowerCase(),
      );
      if (existing) return existing.id;
      // A file has that name: put the folder beside it under a free name.
      return (await this.#files.createFolder(userId, loc, `${name} (folder)`)).id;
    }
  }

  /** Reads the archive straight from storage, in ranges, as its owner. */
  async #reader(job: ExtractJob): Promise<{ size: number; open: () => Promise<ZipFile> }> {
    const { stream } = await this.#files.openContent(job.userId, job.nodeId, {
      versionId: job.versionId,
      range: { start: 0, end: 0 },
    });
    stream.body.destroy();
    const total = stream.totalSize;
    const files = this.#files;
    class StorageReader extends yauzl.RandomAccessReader {
      override _readStreamForRange(start: number, end: number): Readable {
        const out = new PassThrough();
        if (end <= start) {
          out.end();
          return out;
        }
        files
          .openContent(job.userId, job.nodeId, {
            versionId: job.versionId,
            range: { start, end: end - 1 },
          })
          .then(({ stream: s }) => {
            s.body.on('error', (e) => out.destroy(e));
            s.body.pipe(out);
          })
          .catch((e: Error) => out.destroy(e));
        return out;
      }
    }
    const fromReader = promisify(
      yauzl.fromRandomAccessReader.bind(yauzl) as (
        reader: InstanceType<typeof yauzl.RandomAccessReader>,
        size: number,
        options: yauzl.Options,
        cb: (err: Error | null, zip: ZipFile) => void,
      ) => void,
    );
    return {
      size: total,
      open: () =>
        fromReader(new StorageReader(), total, {
          lazyEntries: true,
          autoClose: false,
          decodeStrings: true,
          validateEntrySizes: true,
          // yauzl rejects absolute paths and ".." itself.
          strictFileNames: false,
        }),
    };
  }
}

/** Walks the entries one at a time; `open` streams the current entry's content. */
async function forEachEntry(
  reader: { open: () => Promise<ZipFile> },
  fn: (entry: Entry, open: () => Promise<Readable>) => Promise<void>,
): Promise<void> {
  const zip = await reader.open();
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on('error', reject);
      zip.on('end', () => resolve());
      zip.on('entry', (entry: Entry) => {
        const open = () =>
          new Promise<Readable>((ok, fail) =>
            zip.openReadStream(entry, (err, stream) => (err ? fail(err) : ok(stream))),
          );
        // Errors thrown straight away (not just rejections) must end the walk too.
        Promise.resolve()
          .then(() => fn(entry, open))
          .then(
            () => zip.readEntry(),
            (err: unknown) => reject(err as Error),
          );
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
}

/**
 * Whether any entry's local header starts inside another entry's header or
 * data. Each entry needs at least a header and its compressed bytes before the
 * next can begin; a real zip writes them one after another.
 */
export function overlapping(spans: { start: number; length: number }[]): boolean {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    if (sorted[i]!.start < prev.start + prev.length) return true;
  }
  return false;
}

function formatBytes(n: number) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}
