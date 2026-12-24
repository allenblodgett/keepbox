import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, renameSync, symlinkSync } from 'node:fs';
import {
  access,
  chmod,
  constants,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  BlobNotFoundError,
  IntegrityError,
  type BlobInfo,
  type BlobStore,
  type BlobStream,
  type ByteRange,
  type PartResult,
  type PutOptions,
  type PutResult,
} from './types.ts';
import { assertValidKey, checkIntegrity, Hasher, resolveRange } from './util.ts';

interface Sidecar {
  sha256: string;
  size: number;
  contentType: string | null;
  encryption: { scheme: string; keyId?: string };
}

const META = '.meta.json';
/**
 * Keepbox's own data inside the pool's folder. Everything outside it is the
 * readable copy of people's files (see mirror.ts in @keepbox/files).
 */
export const INTERNAL_DIR = '.keepbox';
/** The product was called Nuvola until 2026-12; its folders kept their data in `.nuvola/`. */
export const FORMER_INTERNAL_DIRS = ['.nuvola'];
const TMP_DIR = '.tmp';
const MULTIPART_DIR = '.multipart';
const UPLOAD_ID = /^[0-9a-f-]{36}$/;

/**
 * Local-filesystem backend. Each object is a file plus a small JSON sidecar
 * (checksum, content type, encryption info), kept under `<folder>/.keepbox/`.
 * Writes stream into `.tmp/`, are fsync'd, then renamed into place. The
 * sidecar goes first, so a visible object always has its metadata. Objects
 * are made read-only: they never change after they're written, and the
 * readable copy of a file is a hard link to the same data.
 */
export class LocalBlobStore implements BlobStore {
  readonly kind = 'local' as const;
  readonly #base: string;
  readonly #root: string;
  #layout: Promise<void> | undefined;

  constructor(root: string) {
    this.#base = resolve(root);
    this.#root = join(this.#base, INTERNAL_DIR);
    adoptFormerInternalDir(this.#base);
  }

  /** The pool's folder (Keepbox's own data is in its `.keepbox` folder). */
  get root(): string {
    return this.#base;
  }

  /** Where an object's bytes are on disk, for the readable copy to link to. */
  async fileFor(key: string): Promise<string> {
    await this.#ready();
    return this.#path(key);
  }

  /**
   * Folders created before the readable layout kept objects at the top
   * level (`blobs/`, `.multipart/`). Move them into `.keepbox/` once; a
   * rename on the same disk, so it's instant whatever the size.
   */
  #ready(): Promise<void> {
    this.#layout ??= (async () => {
      const move = async (from: string, to: string) => {
        try {
          if (!(await stat(join(this.#base, from))).isDirectory()) return;
        } catch {
          return;
        }
        if (
          await stat(join(this.#root, to)).then(
            () => true,
            () => false,
          )
        )
          return;
        await mkdir(this.#root, { recursive: true });
        await rename(join(this.#base, from), join(this.#root, to)).catch((err: unknown) => {
          // Another process (API or worker) moved it first.
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        });
      };
      await move('blobs', 'blobs');
      await move(MULTIPART_DIR, MULTIPART_DIR);
      await rm(join(this.#base, TMP_DIR), { recursive: true, force: true });
    })();
    return this.#layout;
  }

  #path(key: string) {
    assertValidKey(key);
    const full = resolve(this.#root, key);
    // Defense in depth on top of key validation: never leave the root.
    if (!full.startsWith(this.#root + sep)) throw new Error('key escapes storage root');
    return full;
  }

  async put(key: string, body: Readable, options?: PutOptions): Promise<PutResult> {
    await this.#ready();
    const target = this.#path(key);
    const tmpDir = join(this.#root, TMP_DIR);
    await mkdir(tmpDir, { recursive: true });
    const tmp = join(tmpDir, randomUUID());
    const hasher = new Hasher();
    try {
      await pipeline(body, hasher, createWriteStream(tmp, { flags: 'wx' }));
      const fh = await open(tmp, 'r');
      await fh.sync();
      await fh.close();
      checkIntegrity(hasher, options);

      const sidecar: Sidecar = {
        sha256: hasher.sha256,
        size: hasher.bytes,
        contentType: options?.contentType ?? null,
        encryption: options?.encryption ?? { scheme: 'none' },
      };
      await mkdir(dirname(target), { recursive: true });
      const metaTmp = `${tmp}${META}`;
      await writeFile(metaTmp, JSON.stringify(sidecar));
      await rename(metaTmp, target + META);
      await chmod(tmp, 0o444);
      await rename(tmp, target);
      return { key, size: hasher.bytes, sha256: hasher.sha256 };
    } catch (err) {
      await rm(tmp, { force: true });
      await rm(`${tmp}${META}`, { force: true });
      throw err;
    }
  }

  async #sidecar(key: string): Promise<Sidecar | null> {
    try {
      return JSON.parse(await readFile(this.#path(key) + META, 'utf8')) as Sidecar;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async get(key: string, range?: ByteRange): Promise<BlobStream> {
    await this.#ready();
    const path = this.#path(key);
    let totalSize: number;
    try {
      totalSize = (await stat(path)).size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new BlobNotFoundError(key);
      throw err;
    }
    const meta = await this.#sidecar(key);
    if (range) {
      const { start, end } = resolveRange(range, totalSize);
      return {
        body: createReadStream(path, { start, end }),
        size: end - start + 1,
        totalSize,
        contentType: meta?.contentType ?? null,
      };
    }
    return {
      body: createReadStream(path),
      size: totalSize,
      totalSize,
      contentType: meta?.contentType ?? null,
    };
  }

  async head(key: string): Promise<BlobInfo | null> {
    await this.#ready();
    const path = this.#path(key);
    try {
      const st = await stat(path);
      const meta = await this.#sidecar(key);
      return {
        key,
        size: st.size,
        sha256: meta?.sha256 ?? null,
        contentType: meta?.contentType ?? null,
        encryption: meta?.encryption ?? { scheme: 'none' },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await this.#ready();
    const path = this.#path(key);
    await rm(path, { force: true });
    await rm(path + META, { force: true });
  }

  // ---- multipart ------------------------------------------------------------

  #partsDir(uploadId: string) {
    if (!UPLOAD_ID.test(uploadId)) throw new Error('invalid upload id');
    return join(this.#root, MULTIPART_DIR, uploadId);
  }

  async createMultipart(
    key: string,
    options?: Pick<PutOptions, 'contentType' | 'encryption'>,
  ): Promise<string> {
    await this.#ready();
    this.#path(key); // validate early
    const uploadId = randomUUID();
    const dir = this.#partsDir(uploadId);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'upload.json'),
      JSON.stringify({
        key,
        contentType: options?.contentType ?? null,
        encryption: options?.encryption ?? { scheme: 'none' },
      }),
    );
    return uploadId;
  }

  async putPart(
    key: string,
    uploadId: string,
    partNumber: number,
    body: Readable,
    options: { size: number; expectedSha256?: string },
  ): Promise<PartResult> {
    await this.#ready();
    this.#path(key);
    const dir = this.#partsDir(uploadId);
    await stat(join(dir, 'upload.json')).catch(() => {
      throw new BlobNotFoundError(`${key} (upload ${uploadId})`);
    });
    const tmp = join(dir, `${partNumber}.${randomUUID()}.tmp`);
    const hasher = new Hasher();
    try {
      await pipeline(body, hasher, createWriteStream(tmp, { flags: 'wx' }));
      checkIntegrity(hasher, {
        expectedSize: options.size,
        ...(options.expectedSha256 && { expectedSha256: options.expectedSha256 }),
      });
      // Re-sending a part replaces it atomically.
      await rename(tmp, join(dir, `${partNumber}.part`));
      return { partNumber, etag: hasher.sha256, size: hasher.bytes, sha256: hasher.sha256 };
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  async completeMultipart(
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
    options?: Pick<PutOptions, 'expectedSha256' | 'expectedSize'>,
  ): Promise<PutResult> {
    await this.#ready();
    const dir = this.#partsDir(uploadId);
    const meta = JSON.parse(await readFile(join(dir, 'upload.json'), 'utf8')) as Pick<
      Sidecar,
      'contentType' | 'encryption'
    >;
    const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    // Confirm every part is present and is the one the caller recorded.
    for (const p of ordered) {
      const sha = await sha256File(join(dir, `${p.partNumber}.part`)).catch(() => null);
      if (sha !== p.etag) throw new IntegrityError(`part ${p.partNumber} is missing or changed`);
    }
    const files = ordered.map((p) => join(dir, `${p.partNumber}.part`));
    const result = await this.put(key, Readable.from(concatFiles(files)), {
      ...(meta.contentType && { contentType: meta.contentType }),
      encryption: meta.encryption,
      ...options,
    });
    await rm(dir, { recursive: true, force: true });
    return result;
  }

  async abortMultipart(_key: string, uploadId: string): Promise<void> {
    await this.#ready();
    await rm(this.#partsDir(uploadId), { recursive: true, force: true });
  }

  /** Multipart uploads whose parts are still on disk (for maintenance and tests). */
  async incompleteUploads(): Promise<string[]> {
    await this.#ready();
    return readdir(join(this.#root, MULTIPART_DIR)).catch(() => []);
  }

  async check(): Promise<void> {
    await this.#ready();
    await mkdir(join(this.#root, TMP_DIR), { recursive: true });
    await access(this.#root, constants.R_OK | constants.W_OK);
  }

  async *list(prefix: string): AsyncIterable<{ key: string; size: number; lastModified: Date }> {
    await this.#ready();
    const walk = async function* (
      this: LocalBlobStore,
      dir: string,
    ): AsyncGenerator<{ key: string; size: number; lastModified: Date }> {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw err;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const full = join(dir, entry.name);
        const key = relative(this.#root, full).split(sep).join('/');
        if (key === TMP_DIR || key === MULTIPART_DIR) continue;
        if (entry.isDirectory()) yield* walk.call(this, full);
        else if (!entry.name.endsWith(META) && key.startsWith(prefix)) {
          const st = await stat(full);
          yield { key, size: st.size, lastModified: st.mtime };
        }
      }
    };
    yield* walk.call(this, this.#root);
  }
}

async function* concatFiles(paths: string[]): AsyncGenerator<Buffer> {
  for (const path of paths) {
    for await (const chunk of createReadStream(path)) yield chunk as Buffer;
  }
}

async function sha256File(path: string): Promise<string> {
  const hasher = new Hasher();
  await pipeline(
    createReadStream(path),
    hasher,
    new Writable({ write: (_chunk, _enc, done) => done() }),
  );
  return hasher.sha256;
}

/**
 * A folder from before the rename to Keepbox keeps its data in `.nuvola/`.
 * Rename it once, before anything reads the folder (the readable copy's index
 * lives there too). Same disk, so it's instant whatever the size. Sync, as it
 * runs once per pool when the server starts.
 */
function adoptFormerInternalDir(base: string): void {
  const target = join(base, INTERNAL_DIR);
  if (existsSync(target)) return;
  for (const former of FORMER_INTERNAL_DIRS) {
    const from = join(base, former);
    if (!existsSync(from)) continue;
    try {
      renameSync(from, target);
      // A release from before the rename (after a rollback) still finds its data.
      symlinkSync(INTERNAL_DIR, from);
    } catch (err) {
      // Another process (API or worker) moved it first.
      if (
        (err as NodeJS.ErrnoException).code !== 'ENOENT' &&
        (err as NodeJS.ErrnoException).code !== 'EEXIST'
      )
        throw err;
    }
    return;
  }
}
