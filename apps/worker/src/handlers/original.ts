import { createWriteStream } from 'node:fs';
import { symlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { StoragePools } from '@keepbox/files';
import { LocalBlobStore } from '@keepbox/storage';

/**
 * Puts a stored object at `path` for tools that read files (ffmpeg, ExifTool,
 * sharp). From a folder pool it's a link to the object on disk, so nothing is
 * copied (a 10 GB video used to be copied in full, into memory where /tmp is
 * a RAM disk); from S3 it's downloaded. `path` keeps the name's extension,
 * which the tools use as a hint.
 */
export async function placeOriginal(pools: StoragePools, pool: string, key: string, path: string) {
  const store = await pools.store(pool);
  if (store instanceof LocalBlobStore) {
    await symlink(await store.fileFor(key), path);
    return;
  }
  await pipeline((await store.get(key)).body, createWriteStream(path));
}
