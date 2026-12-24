import { createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { availableParallelism } from 'node:os';
import type { Actor, FilesService } from '@keepbox/files';
import { scratchName, type Renderer } from './render.ts';

/** What the thumbnailer needs from a logger (pino's child loggers fit). */
interface Log {
  info(obj: object, msg: string): void;
}

/**
 * Thumbnails for Files (CLOUD-59): photos (including RAW and HEIC, as in
 * Photos), video frames, and the first page of PDFs and office documents
 * (rendered by the office server). One small WebP per file version, made on
 * first request and cached on disk; versions never change, so neither do
 * their thumbnails. Anything that can't be previewed answers "none" and
 * clients show the file's icon.
 *
 * The API serves them (GET /files/:id/thumbnail); the worker also makes them
 * in the background when a file arrives (`warm`), so a newly imported folder
 * doesn't wait for each one as it scrolls into view. Both use the same cache
 * folder.
 */
export type ThumbnailKind = 'photo' | 'video' | 'document';

const PHOTO =
  /\.(jpe?g|png|gif|webp|avif|tiff?|bmp|heic|heif|3fr|arw|cr2|cr3|crw|dng|erf|nef|nrw|orf|pef|raf|raw|rw2|rwl|sr2|srf|srw|x3f)$/i;
const VIDEO = /\.(mp4|m4v|mov|webm|mkv|avi|3gp|mts|m2ts)$/i;
const DOCUMENT = /\.(pdf|docx?|odt|rtf|xlsx?|ods|pptx?|odp|odg)$/i;
/** Bigger originals aren't copied just for a thumbnail. */
const MAX_BYTES = { photo: 300 * 2 ** 20, video: 2 * 2 ** 30, document: 100 * 2 ** 20 };

export function thumbnailKind(name: string, mimeType: string | null): ThumbnailKind | null {
  const mime = mimeType ?? '';
  if (PHOTO.test(name) || /^image\/(?!svg)/.test(mime)) return 'photo';
  if (VIDEO.test(name) || mime.startsWith('video/')) return 'video';
  if (DOCUMENT.test(name) || mime === 'application/pdf') return 'document';
  return null;
}

export class FileThumbnails {
  readonly #files: FilesService;
  readonly #renderer: Renderer;
  readonly #dir: string;
  readonly #office: () => Promise<string | null>;
  readonly #log: Log;
  readonly #concurrency: number;
  readonly #inFlight = new Map<string, Promise<string | null>>();
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(
    files: FilesService,
    renderer: Renderer,
    options: {
      cacheDir?: string;
      /** The office server's address when one is connected (renders document pages). */
      officeUrl: () => Promise<string | null>;
      log: Log;
      /** Renders at a time [half the CPUs, at least 2]. */
      concurrency?: number;
    },
  ) {
    this.#files = files;
    this.#renderer = renderer;
    this.#dir = options.cacheDir ?? join(tmpdir(), 'keepbox-thumbnails');
    this.#office = options.officeUrl;
    this.#log = options.log;
    this.#concurrency = options.concurrency ?? Math.max(2, Math.floor(availableParallelism() / 2));
  }

  /**
   * The thumbnail for what `userId` may see, or null when there's none.
   * Access is checked on every call (cached thumbnails included).
   */
  async get(userId: string, nodeId: string): Promise<{ data: Buffer; versionId: string } | null> {
    const made = await this.#ensure(userId, nodeId);
    return made ? { data: await readFile(made.file), versionId: made.versionId } : null;
  }

  /**
   * Makes a file's thumbnail ahead of time, as the system (the worker, when a
   * file arrives). Documents are left for the first request, which knows the
   * office server.
   */
  async warm(nodeId: string): Promise<boolean> {
    return (await this.#ensure({ system: true }, nodeId, { documents: false })) !== null;
  }

  async #ensure(
    actor: Actor,
    nodeId: string,
    options: { documents?: boolean } = {},
  ): Promise<{ file: string; versionId: string } | null> {
    const { node, current } = await this.#files.get(actor, nodeId);
    if (node.kind !== 'file' || !current) return null;
    const kind = thumbnailKind(node.name, current.mimeType);
    if (!kind || current.sizeBytes > MAX_BYTES[kind]) return null;
    if (kind === 'document' && options.documents === false) return null;
    const file = join(this.#dir, `${current.id}.webp`);
    const none = join(this.#dir, `${current.id}.none`);
    if (await exists(file)) return { file, versionId: current.id };
    if (await exists(none)) return null;

    let job = this.#inFlight.get(current.id);
    if (!job) {
      job = this.#limit(() =>
        this.#render(actor, nodeId, current.id, node.name, kind, file, none),
      ).finally(() => this.#inFlight.delete(current.id));
      this.#inFlight.set(current.id, job);
    }
    const made = await job;
    return made ? { file: made, versionId: current.id } : null;
  }

  async #render(
    actor: Actor,
    nodeId: string,
    versionId: string,
    name: string,
    kind: ThumbnailKind,
    file: string,
    none: string,
  ): Promise<string | null> {
    await mkdir(this.#dir, { recursive: true });
    // Work next to the cache, so the finished file is renamed into place on the same disk
    // (from /tmp, often another disk or RAM, the rename would fail).
    const work = await mkdtemp(join(this.#dir, '.work-'));
    try {
      const opened = await this.#files.openContent(actor, nodeId, { versionId });
      // Photos and videos: the name's extension only when it's a real media one, so
      // it can't choose how ffmpeg reads the file. Documents keep theirs (the office
      // server gets the name, not this path).
      const ext = /\.[a-z0-9]{1,8}$/i.exec(name)?.[0] ?? '';
      const original = join(
        work,
        kind === 'document' ? `original${DOCUMENT.test(ext) ? ext : ''}` : scratchName(name, kind),
      );
      await pipeline(opened.stream.body, createWriteStream(original));

      let source = original;
      if (kind === 'document') {
        const office = await this.#office();
        // Without an office server, documents keep their icons (not cached: one may be connected later).
        if (!office) return null;
        source = join(work, 'page.png');
        await writeFile(source, await firstPage(office, original, name));
      }
      await this.#renderer.renderThumbnail(source, work, {
        name,
        kind: kind === 'document' ? 'still' : kind,
      });
      await rename(join(work, 'thumb.webp'), file);
      return file;
    } catch (err) {
      // Damaged or unusual files: remember, so they aren't retried on every listing.
      this.#log.info({ err, nodeId, versionId }, 'no thumbnail for this file');
      await writeFile(none, '').catch(() => undefined);
      return null;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** A few renders at a time; the rest wait their turn. */
  async #limit<T>(work: () => Promise<T>): Promise<T> {
    if (this.#running >= this.#concurrency)
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    this.#running++;
    try {
      return await work();
    } finally {
      this.#running--;
      this.#waiting.shift()?.();
    }
  }
}

/** The office server's convert-to: the first page as PNG. */
async function firstPage(officeUrl: string, path: string, name: string): Promise<Buffer> {
  const form = new FormData();
  form.append('data', new Blob([await readFile(path)]), name);
  const res = await fetch(new URL('/cool/convert-to/png', officeUrl), {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`The office server couldn’t render it (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
