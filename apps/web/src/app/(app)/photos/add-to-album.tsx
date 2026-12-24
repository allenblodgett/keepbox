'use client';

import { BookImage, Plus } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../components/auth-card';
import { Dialog } from '../../../components/ui';
import { api } from '../../../lib/api';
import type { Album, MediaAsset } from './types';

/** Adds selected items to an existing album of their library, or a new one. */
export function AddToAlbumDialog({
  assets,
  onClose,
  onDone,
}: {
  assets: MediaAsset[];
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const spaceIds = [...new Set(assets.map((a) => a.spaceId))];
  const spaceId = spaceIds.length === 1 ? spaceIds[0]! : null;
  const [albums, setAlbums] = useState<Album[] | null>(null);
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const ids = assets.map((a) => a.id);
  const what = `${ids.length} item${ids.length === 1 ? '' : 's'}`;

  useEffect(() => {
    if (!spaceId) return;
    api<Album[]>(`/media/albums?spaceId=${spaceId}`).then(setAlbums, (err: Error) =>
      setError(err.message),
    );
  }, [spaceId]);

  function create(e: FormEvent) {
    e.preventDefault();
    api<{ id: string }>('/media/albums', { body: { spaceId, title: title.trim(), assetIds: ids } })
      .then(() => onDone(`Created “${title.trim()}” with ${what}`))
      .catch((err: Error) => setError(err.message));
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={`Add ${what} to an album`}>
      <ErrorAlert message={error} />
      {!spaceId ? (
        <p>
          These come from different libraries. Albums hold items from one library, so pick items
          from just one.
        </p>
      ) : (
        <>
          <form className="inline-form" onSubmit={create}>
            <label htmlFor="new-album" className="sr-only">
              New album name
            </label>
            <input
              id="new-album"
              type="text"
              placeholder="New album name"
              maxLength={200}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <button type="submit" className="button" disabled={!title.trim()}>
              <Plus size={16} /> Create
            </button>
          </form>
          <h3 className="share-heading">Or add to</h3>
          {albums === null ? (
            <p className="meta">Loading…</p>
          ) : albums.length === 0 ? (
            <p className="meta">No albums in this library yet.</p>
          ) : (
            <ul className="album-pick">
              {albums.map((a) => (
                <li key={a.id}>
                  <button
                    type="button"
                    onClick={() =>
                      void api<{ added: number }>(`/media/albums/${a.id}/items`, { body: { ids } })
                        .then((r) =>
                          onDone(
                            r.added === ids.length
                              ? `Added ${what} to “${a.title}”`
                              : `Added ${r.added} to “${a.title}” (the rest were already there)`,
                          ),
                        )
                        .catch((err: Error) => setError(err.message))
                    }
                  >
                    <BookImage size={18} />
                    <span className="grow">{a.title}</span>
                    <span className="meta">{a.count}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Dialog>
  );
}
