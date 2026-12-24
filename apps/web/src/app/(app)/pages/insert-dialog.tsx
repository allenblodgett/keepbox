'use client';

import { ChevronRight, FolderClosed, Images } from 'lucide-react';
import { useEffect, useState } from 'react';
import { FileIcon } from '../../../components/file-icon';
import { Dialog } from '../../../components/ui';
import { api } from '../../../lib/api';
import { formatSize } from '../files/format';
import { fileKind, isBrowserImage, type FileNode } from '../files/types';

export type Picked =
  | { kind: 'file'; node: FileNode }
  | { kind: 'image'; node: FileNode }
  | { kind: 'folder'; spaceId: string; id: string | null; name: string }
  | { kind: 'album'; id: string; title: string };

interface Album {
  id: string;
  title: string;
  count: number;
}

/**
 * Picks something from the space to show on a page: a file, an image, a
 * folder (its contents are listed), or an album.
 */
export function InsertDialog({
  open,
  onOpenChange,
  spaceId,
  spaceName,
  want,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  spaceName: string;
  /** What to offer: anything, or only images. */
  want: 'any' | 'image';
  onPick: (picked: Picked) => void;
}) {
  const [tab, setTab] = useState<'files' | 'albums'>('files');
  const [trail, setTrail] = useState<{ id: string; name: string }[]>([]);
  const [items, setItems] = useState<FileNode[] | null>(null);
  const [albums, setAlbums] = useState<Album[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const folderId = trail.at(-1)?.id ?? null;

  useEffect(() => {
    if (!open) return;
    setTrail([]);
    setTab('files');
  }, [open]);

  useEffect(() => {
    if (!open || tab !== 'files') return;
    setItems(null);
    api<FileNode[]>(`/files?spaceId=${spaceId}${folderId ? `&parentId=${folderId}` : ''}`).then(
      (list) => {
        setItems(
          [...list].sort(
            (a, b) =>
              Number(b.kind === 'folder') - Number(a.kind === 'folder') ||
              a.name.localeCompare(b.name),
          ),
        );
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, [open, tab, spaceId, folderId]);

  useEffect(() => {
    if (!open || tab !== 'albums') return;
    api<Album[]>(`/media/albums?spaceId=${spaceId}`).then(setAlbums, () => setAlbums([]));
  }, [open, tab, spaceId]);

  const pick = (p: Picked) => {
    onPick(p);
    onOpenChange(false);
  };
  const shown =
    want === 'image'
      ? (items ?? []).filter((n) => n.kind === 'folder' || isBrowserImage(n))
      : (items ?? []);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={want === 'image' ? 'Insert an image' : 'Insert from this space'}
      wide
    >
      {want === 'any' && (
        <div
          className="segmented"
          role="radiogroup"
          aria-label="What to insert"
          style={{ marginBottom: 12 }}
        >
          <button
            type="button"
            role="radio"
            aria-checked={tab === 'files'}
            onClick={() => setTab('files')}
          >
            <FolderClosed size={15} /> Files and folders
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={tab === 'albums'}
            onClick={() => setTab('albums')}
          >
            <Images size={15} /> Albums
          </button>
        </div>
      )}

      {tab === 'files' ? (
        <>
          <div className="insert-trail">
            <ol className="page-crumbs">
              <li>
                <button type="button" onClick={() => setTrail([])}>
                  {spaceName}
                </button>
              </li>
              {trail.map((t, i) => (
                <li key={t.id}>
                  <ChevronRight size={14} />
                  <button type="button" onClick={() => setTrail(trail.slice(0, i + 1))}>
                    {t.name}
                  </button>
                </li>
              ))}
            </ol>
            {want === 'any' && (
              <button
                type="button"
                className="button secondary"
                onClick={() =>
                  pick({
                    kind: 'folder',
                    spaceId,
                    id: folderId,
                    name: trail.at(-1)?.name ?? spaceName,
                  })
                }
              >
                Show this folder on the page
              </button>
            )}
          </div>
          {error && <p className="error">{error}</p>}
          <ul className="insert-list" aria-label="Items">
            {items === null && !error && <li className="muted">Loading…</li>}
            {items !== null && shown.length === 0 && (
              <li className="muted">
                {want === 'image' ? 'No images here.' : 'This folder is empty.'}
              </li>
            )}
            {shown.map((n) => (
              <li key={n.id}>
                <button
                  type="button"
                  onClick={() =>
                    n.kind === 'folder'
                      ? setTrail([...trail, { id: n.id, name: n.name }])
                      : pick({
                          kind: want === 'image' || isBrowserImage(n) ? 'image' : 'file',
                          node: n,
                        })
                  }
                >
                  <FileIcon kind={fileKind(n)} size={20} />
                  <span className="grow">{n.name}</span>
                  <span className="muted">
                    {n.kind === 'folder' ? <ChevronRight size={16} /> : formatSize(n.size)}
                  </span>
                </button>
                {n.kind === 'file' && isBrowserImage(n) && want === 'any' && (
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => pick({ kind: 'file', node: n })}
                    title="Show it as a file card instead of the picture"
                  >
                    as a file
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <ul className="insert-list" aria-label="Albums">
          {albums === null && <li className="muted">Loading…</li>}
          {albums?.length === 0 && <li className="muted">This space has no albums.</li>}
          {albums?.map((a) => (
            <li key={a.id}>
              <button
                type="button"
                onClick={() => pick({ kind: 'album', id: a.id, title: a.title })}
              >
                <Images size={20} />
                <span className="grow">{a.title}</span>
                <span className="muted">{a.count}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
