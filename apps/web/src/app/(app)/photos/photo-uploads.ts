'use client';

import { useCallback, useRef, useState } from 'react';
import type { UploadItem } from '../files/upload-panel';
import { api } from '../../../lib/api';
import { startUpload } from '../files/uploader';
import { albumTitle, type PickedFile } from './folder-import';

/** What the file picker offers: photos, videos, camera RAW and XMP sidecars. */
export const PHOTO_ACCEPT =
  'image/*,video/*,.xmp,.3fr,.arw,.cr2,.cr3,.crw,.dng,.erf,.fff,.iiq,.kdc,.mef,.mos,.mrw,.nef,.nrw,.orf,.pef,.raf,.raw,.rw2,.rwl,.sr2,.srf,.srw,.x3f,.heic,.heif,.mov,.mkv,.avi,.mts,.m2ts';

/** Files started at once; the uploader itself lets three run across all batches. */
const PARALLEL = 3;

/**
 * Uploads straight into a Photos library (CLOUD-4: Photos is its own app),
 * through the same uploader as Files: small files in one request, larger
 * ones in checksummed, resumable parts with automatic retries. Sidecars
 * (.xmp) go last, so the photo they belong to is already there.
 */
export function usePhotoUploads(onFinished: (message?: string) => void) {
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const seq = useRef(0);
  const pending = useRef(0);

  const start = useCallback(
    (files: (File | PickedFile)[], spaceId: string, options: { albumPerFolder?: boolean } = {}) => {
      const items = files.map((f) =>
        f instanceof File
          ? { file: f, folder: '', id: ++seq.current }
          : { file: f.file, folder: f.folder, id: ++seq.current },
      );
      /** Library item per upload, for albums by folder. */
      const assetOf = new Map<number, string>();
      setUploads((u) => [
        ...u,
        ...items.map(({ file, id }) => ({
          id,
          name: file.name,
          loaded: 0,
          total: file.size,
          file,
        })),
      ]);
      pending.current += items.length;
      const update = (id: number, change: Partial<UploadItem>) =>
        setUploads((u) => u.map((x) => (x.id === id ? { ...x, ...change } : x)));

      const one = async ({ file, id }: { file: File; id: number }) => {
        const handle = startUpload(spaceId, { target: 'media' }, file, (loaded, total, note) =>
          update(id, { loaded, total, ...(note !== undefined ? { note } : { note: undefined }) }),
        );
        update(id, { handle });
        try {
          const result = await handle.done;
          const r = result as { status?: string; assetId?: string } | undefined;
          if (r?.assetId && r.status !== 'sidecar') assetOf.set(id, r.assetId);
          update(id, {
            done: true,
            loaded: file.size,
            note:
              result?.status === 'duplicate'
                ? 'Already in your library'
                : result?.status === 'sidecar'
                  ? 'Edits applied to the photo'
                  : undefined,
          });
        } catch (err) {
          update(id, {
            error: (err as Error).name === 'AbortError' ? 'Cancelled' : (err as Error).message,
          });
        }
      };

      void (async () => {
        const isSidecar = ({ file }: { file: File }) => /\.xmp$/i.test(file.name);
        const queue = items.filter((i) => !isSidecar(i));
        await Promise.all(
          Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
            for (let next = queue.shift(); next; next = queue.shift()) await one(next);
          }),
        );
        for (const s of items.filter(isSidecar)) await one(s);
        // One album per folder (reusing albums that already have the name).
        let message: string | undefined;
        if (options.albumPerFolder) {
          const groups = new Map<string, string[]>();
          for (const it of items) {
            const assetId = assetOf.get(it.id);
            if (!it.folder || !assetId) continue;
            const title = albumTitle(it.folder);
            groups.set(title, [...(groups.get(title) ?? []), assetId]);
          }
          if (groups.size) {
            try {
              const albums = await api<{ title: string; created: boolean }[]>(
                '/media/albums/by-title',
                {
                  body: {
                    spaceId,
                    groups: [...groups].map(([title, assetIds]) => ({ title, assetIds })),
                  },
                },
              );
              message = `Added to ${albums.length === 1 ? 'album' : 'albums'} ${albums.map((a) => `“${a.title}”`).join(', ')}`;
            } catch (err) {
              message = `Uploaded, but the albums couldn’t be made: ${(err as Error).message}`;
            }
          }
        }
        pending.current -= items.length;
        if (pending.current === 0 || message) onFinished(message);
      })();
    },
    [onFinished],
  );

  return { uploads, start, clear: () => setUploads([]) };
}
