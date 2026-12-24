'use client';

import { Images } from 'lucide-react';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../components/auth-card';
import { Dialog } from '../../../components/ui';
import { api } from '../../../lib/api';
import { fileKind, type FileNode, type Space } from './types';

interface ImportResult {
  added: number;
  alreadyThere: number;
  sidecars: number;
  skipped: number;
  albums: { id: string; title: string; created: boolean; added: number }[];
}

/** Whether "Add to Photos" applies: folders, photos and videos. */
export const canAddToPhotos = (nodes: FileNode[]) =>
  nodes.length > 0 &&
  nodes.some((n) => n.kind === 'folder' || ['image', 'video'].includes(fileKind(n)));

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

/**
 * "Add to Photos" (CLOUD-26): photos and videos from Files (folders included,
 * with everything inside) go into a Photos library. Nothing is copied, and
 * pictures already there are skipped, so doing it again is harmless.
 */
export function AddToPhotosDialog({
  nodes,
  spaces,
  onClose,
}: {
  nodes: FileNode[];
  spaces: Space[];
  onClose: () => void;
}) {
  const libraries = spaces.filter((s) => s.role === 'owner' || s.role === 'editor');
  const [spaceId, setSpaceId] = useState(
    libraries.find((s) => s.kind === 'personal')?.id ?? libraries[0]?.id ?? '',
  );
  const hasFolders = nodes.some((n) => n.kind === 'folder');
  const [albums, setAlbums] = useState(hasFolders);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const what = nodes.length === 1 ? `“${nodes[0]!.name}”` : plural(nodes.length, 'item');

  function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    api<ImportResult>('/media/import/files', {
      body: { spaceId, nodeIds: nodes.map((n) => n.id), albumPerFolder: hasFolders && albums },
    })
      .then(setResult, (err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Add ${what} to Photos`}
      description="Photos and videos go into your library. Nothing is copied: they use no extra space, and stay in Files too."
    >
      <ErrorAlert message={error} />
      {result ? (
        <div className="form" role="status">
          <p style={{ margin: 0 }}>
            <strong>{plural(result.added, 'item')} added</strong>
            {result.alreadyThere > 0 &&
              ` · ${result.alreadyThere.toLocaleString()} already in Photos`}
            {result.sidecars > 0 && ` · edits from ${plural(result.sidecars, 'sidecar')} applied`}
            {result.skipped > 0 && ` · ${plural(result.skipped, 'other file')} left out`}
          </p>
          {result.albums.length > 0 && (
            <p className="meta" style={{ margin: 0 }}>
              Albums:{' '}
              {result.albums.map((a) => `${a.title}${a.created ? ' (new)' : ''}`).join(', ')}
            </p>
          )}
          <p className="meta" style={{ margin: 0 }}>
            Thumbnails and details appear in Photos over the next few moments.
          </p>
          <div className="actions">
            <Link className="button" href="/photos">
              <Images size={16} /> Open Photos
            </Link>
            <button type="button" className="button secondary" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <form className="form" onSubmit={submit}>
          {libraries.length > 1 && (
            <div className="field">
              <label htmlFor="photos-library">Library</label>
              <select
                id="photos-library"
                className="select"
                value={spaceId}
                onChange={(e) => setSpaceId(e.target.value)}
              >
                {libraries.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.kind === 'personal' ? 'My library' : s.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          {hasFolders && (
            <label className="check-row">
              <input
                type="checkbox"
                checked={albums}
                onChange={(e) => setAlbums(e.target.checked)}
              />{' '}
              Make an album for each folder
            </label>
          )}
          <div className="actions">
            <button type="submit" className="button" disabled={busy || !spaceId}>
              {busy ? 'Adding…' : 'Add to Photos'}
            </button>
            <button type="button" className="button secondary" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
