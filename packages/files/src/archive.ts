import { PassThrough, type Readable } from 'node:stream';
import type { BlobStore } from '@keepbox/storage';
import { StoragePools } from './pools.ts';
import { ZipFile } from 'yazl';
import type { ArchiveEntry } from './service.ts';

/**
 * Streams a zip of `entries`. Each file is opened only when its turn comes, so
 * a folder of thousands of files never holds thousands of open streams, and
 * memory stays flat however large the download. Entries are stored
 * uncompressed (most files people zip, such as photos and video, are already
 * compressed), which also lets the exact archive size be known before the
 * first byte, for an accurate download progress bar. ZIP64 is used as needed
 * for large archives.
 */
export function zipStream(
  storage: StoragePools | BlobStore,
  entries: ArchiveEntry[],
): { body: Readable; size: Promise<number> } {
  const zip = new ZipFile();
  const used = new Set<string>();
  for (const e of entries) {
    if ('data' in e) {
      zip.addBuffer(e.data, uniquePath(e.path, used), { mtime: e.mtime, compress: true });
      continue;
    }
    zip.addReadStreamLazy(
      uniquePath(e.path, used),
      { mtime: e.mtime, compress: false, size: e.size },
      (cb) => {
        const store =
          storage instanceof StoragePools ? storage.store(e.storagePool) : Promise.resolve(storage);
        store
          .then((b) => b.get(e.blobKey))
          .then(
            (s) => cb(null, s.body),
            (err: Error) => cb(err, null as unknown as Readable),
          );
      },
    );
  }
  // yazl passes the total size to this callback (see its README); @types/yazl
  // still declares it as taking no arguments.
  const onSize = ((total: number) => resolveSize(total)) as unknown as () => void;
  let resolveSize!: (n: number) => void;
  const size = new Promise<number>((resolve) => (resolveSize = resolve));
  zip.end(undefined, onSize);
  const body = new PassThrough();
  zip.outputStream.pipe(body);
  zip.on('error', (err: Error) => body.destroy(err));
  return { body, size };
}

/** Zip paths must be unique; "a.txt" twice becomes "a.txt" and "a (2).txt". */
function uniquePath(path: string, used: Set<string>): string {
  let candidate = path.replace(/^\/+/, '') || 'file';
  for (let i = 2; used.has(candidate.toLowerCase()); i++) {
    candidate = path.replace(/(\.[^./]+)?$/, (ext) => ` (${i})${ext}`);
  }
  used.add(candidate.toLowerCase());
  return candidate;
}
