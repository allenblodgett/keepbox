'use client';

import { BookImage, Plus, Users } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../../../lib/api';
import { useLive } from '../../../../lib/realtime';
import { NameDialog } from '../../files/dialogs';
import type { Album } from '../types';

const range = (a: Album) => {
  if (!a.firstAt || !a.lastAt) return null;
  const fmt = (d: string) =>
    new Date(d).toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' });
  return fmt(a.firstAt) === fmt(a.lastAt) ? fmt(a.firstAt) : `${fmt(a.firstAt)} – ${fmt(a.lastAt)}`;
};

/** Albums (CLOUD-25): every album in your libraries and those shared with you. */
export default function AlbumsPage() {
  const router = useRouter();
  const [albums, setAlbums] = useState<Album[] | null>(null);
  const [personal, setPersonal] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [libraries, setLibraries] = useState<string[]>([]);
  const loadAlbums = useCallback(() => {
    api<Album[]>('/media/albums').then(setAlbums, (err: Error) => setError(err.message));
  }, []);
  useEffect(() => {
    loadAlbums();
    api<{ id: string; kind: string }[]>('/spaces').then(
      (s) => {
        setPersonal(s.find((x) => x.kind === 'personal')?.id ?? null);
        setLibraries(s.map((x) => x.id));
      },
      () => {},
    );
  }, [loadAlbums]);
  // New, renamed and removed albums in any library you use; 'shared' covers albums shared with you.
  useLive([...libraries.map((id) => `library:${id}`), 'shared'], loadAlbums);

  return (
    <main className="explorer photos-page">
      <div className="explorer-header">
        <div className="header-row">
          <h1 className="page-title">Albums</h1>
          <span className="grow" />
          <button
            type="button"
            className="button"
            disabled={!personal}
            onClick={() => setCreating(true)}
          >
            <Plus size={16} /> New album
          </button>
        </div>
      </div>
      {error && <div className="alert error">{error}</div>}
      {albums === null ? (
        <p className="meta">Loading…</p>
      ) : albums.length === 0 ? (
        <div className="empty-state">
          <BookImage size={56} strokeWidth={1.2} />
          <h2>No albums yet</h2>
          <p>Create one here, or select photos in the timeline and choose “Add to album”.</p>
        </div>
      ) : (
        <>
          <AlbumGrid label="Albums" albums={albums.filter((a) => !a.sharedWithMe)} />
          {albums.some((a) => a.sharedWithMe) && (
            <>
              <h2 className="section-title">Shared with you</h2>
              <AlbumGrid label="Shared with you" albums={albums.filter((a) => a.sharedWithMe)} />
            </>
          )}
        </>
      )}
      <NameDialog
        open={creating}
        title="New album"
        initial=""
        submitLabel="Create"
        onClose={() => setCreating(false)}
        onSubmit={async (title) => {
          const { id } = await api<{ id: string }>('/media/albums', {
            body: { spaceId: personal, title },
          });
          router.push(`/photos/albums/${id}`);
        }}
      />
    </main>
  );
}

function AlbumGrid({ albums, label }: { albums: Album[]; label: string }) {
  return (
    <ul className="card-grid" aria-label={label}>
      {albums.map((a) => (
        <li key={a.id}>
          <Link href={`/photos/albums/${a.id}`} className="photo-card">
            <span className="photo-card-cover">
              {a.coverAssetId ? (
                <img
                  src={`/api/v1/media/assets/${a.coverAssetId}/rendition/thumb`}
                  alt=""
                  loading="lazy"
                />
              ) : (
                <BookImage size={36} strokeWidth={1.2} />
              )}
              {a.sharedOut && (
                <span className="card-badge" title="Shared">
                  <Users size={13} aria-hidden="true" /> Shared
                </span>
              )}
            </span>
            <span className="photo-card-text">
              <strong title={a.title}>{a.title}</strong>
              <small>
                {a.count.toLocaleString()} {a.count === 1 ? 'item' : 'items'}
                {range(a) && ` · ${range(a)}`}
              </small>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
