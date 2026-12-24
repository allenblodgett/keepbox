'use client';

import { FadeImg } from '../../../../../components/fade-img';
import {
  ArrowLeft,
  MessageSquare,
  Check,
  Download,
  ImagePlus,
  ImageUp,
  MinusCircle,
  Search,
  Share2,
  Trash2,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Dialog, useToast } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { useLive } from '../../../../../lib/realtime';
import { CommentsThread } from '../../../../../components/comments';
import { PresenceAvatars } from '../../../../../components/presence';
import { ConfirmDialog } from '../../../files/dialogs';
import { ShareDialog } from '../../../files/share-dialog';
import { justify } from '../../justify';
import { MediaViewer } from '../../media-viewer';
import { PhotoTile } from '../../timeline';
import { aspect, thumbSrc, type MediaAsset } from '../../types';

interface AlbumDetail {
  id: string;
  spaceId: string;
  title: string;
  description: string | null;
  coverAssetId: string | null;
  role: 'viewer' | 'commenter' | 'editor' | 'owner';
  items: MediaAsset[];
}

/** One album (CLOUD-25): its photos in album order, editable by people who can edit it. */
export function AlbumView({ albumId }: { albumId: string }) {
  const router = useRouter();
  const toast = useToast();
  const grid = useRef<HTMLDivElement>(null);
  const [album, setAlbum] = useState<AlbumDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [width, setWidth] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [viewing, setViewing] = useState<number | null>(null);
  const [dialog, setDialog] = useState<'add' | 'delete' | 'share' | null>(null);
  const [title, setTitle] = useState('');
  /** The album's conversation, in a sidebar (CLOUD-47). */
  const [showComments, setShowComments] = useState(false);
  // A link from a comment notification opens it (CLOUD-48).
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('comments') === '1') setShowComments(true);
  }, []);
  const [description, setDescription] = useState('');

  const loaded = useRef<AlbumDetail | null>(null);
  const load = useCallback(async () => {
    try {
      const a = await api<AlbumDetail>(`/media/albums/${albumId}`);
      const prev = loaded.current;
      loaded.current = a;
      setAlbum(a);
      // Keep what is being typed: follow the title and description only while
      // they still match what was last loaded.
      setTitle((t) => (prev && t !== prev.title ? t : a.title));
      setDescription((d) => (prev && d !== (prev.description ?? '') ? d : (a.description ?? '')));
    } catch {
      setMissing(true);
    }
  }, [albumId]);
  useEffect(() => {
    void load();
  }, [load]);
  useLive([`album:${albumId}`], () => void load());

  useLayoutEffect(() => {
    const el = grid.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [album === null]);

  const layout = useMemo(
    () =>
      album && width
        ? justify(album.items.map(aspect), width, { targetHeight: 220, gap: 4 })
        : null,
    [album, width],
  );

  if (missing) {
    return (
      <main className="explorer photos-page">
        <div className="empty-state">
          <h2>Album not found</h2>
          <p className="meta">It may have been deleted, or it isn’t shared with you.</p>
          <Link href="/photos/albums" className="button secondary">
            Back to albums
          </Link>
        </div>
      </main>
    );
  }
  if (!album) return <p className="empty-state">Loading…</p>;

  const editable = album.role === 'editor' || album.role === 'owner';
  const ids = [...selected];
  const patch = (body: Record<string, unknown>, message: string) =>
    api(`/media/albums/${albumId}`, { method: 'PATCH', body })
      .then(() => {
        toast.show(message);
        return load();
      })
      .catch((err: Error) => toast.show(err.message));

  return (
    <main className="explorer photos-page">
      <div className="explorer-header album-header">
        <Link href="/photos/albums" className="button ghost back-link">
          <ArrowLeft size={16} /> Albums
        </Link>
        {selected.size > 0 ? (
          <div className="selection-bar" role="toolbar" aria-label="Selection">
            <button
              type="button"
              className="icon-btn"
              aria-label="Clear selection"
              onClick={() => setSelected(new Set())}
            >
              <X size={18} />
            </button>
            <strong>{selected.size} selected</strong>
            <span className="grow" />
            {editable && selected.size === 1 && (
              <button
                type="button"
                className="button ghost"
                onClick={() => {
                  setSelected(new Set());
                  void patch({ coverAssetId: ids[0] }, 'Album cover changed');
                }}
              >
                <ImageUp size={16} /> Make cover
              </button>
            )}
            {editable && (
              <button
                type="button"
                className="button ghost"
                onClick={() =>
                  void api(`/media/albums/${albumId}/items/remove`, { body: { ids } }).then(() => {
                    setSelected(new Set());
                    toast.show(`Removed ${ids.length} from the album (still in your library)`);
                    return load();
                  })
                }
              >
                <MinusCircle size={16} /> Remove from album
              </button>
            )}
          </div>
        ) : (
          <div className="header-row">
            {editable ? (
              <input
                className="album-title-input"
                aria-label="Album title"
                value={title}
                maxLength={200}
                onChange={(e) => setTitle(e.target.value)}
                onBlur={() =>
                  title.trim() &&
                  title.trim() !== album.title &&
                  void patch({ title: title.trim() }, 'Renamed')
                }
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              />
            ) : (
              <h1 className="page-title">{album.title}</h1>
            )}
            <span className="grow" />
            <PresenceAvatars topic={`album:${albumId}`} />
            <button
              type="button"
              className="button ghost"
              aria-pressed={showComments}
              onClick={() => setShowComments((v) => !v)}
            >
              <MessageSquare size={16} /> Comments
            </button>
            <a
              className="button ghost"
              href={`/api/v1/media/albums/${albumId}/archive`}
              download
              title="Download the album’s originals as a zip"
            >
              <Download size={16} /> Download
            </a>
            {editable && (
              <button type="button" className="button ghost" onClick={() => setDialog('share')}>
                <Share2 size={16} /> Share
              </button>
            )}
            {editable && (
              <>
                <button type="button" className="button" onClick={() => setDialog('add')}>
                  <ImagePlus size={16} /> Add photos
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Delete album"
                  onClick={() => setDialog('delete')}
                >
                  <Trash2 size={18} />
                </button>
              </>
            )}
          </div>
        )}
        {editable ? (
          <input
            className="album-description-input"
            aria-label="Album description"
            placeholder="Add a description"
            value={description}
            maxLength={5000}
            onChange={(e) => setDescription(e.target.value)}
            onBlur={() =>
              description.trim() !== (album.description ?? '') &&
              void patch({ description: description.trim() || null }, 'Saved')
            }
          />
        ) : (
          album.description && <p className="meta">{album.description}</p>
        )}
        <p className="meta" style={{ margin: 0 }}>
          {album.items.length.toLocaleString()} {album.items.length === 1 ? 'item' : 'items'}
          {!editable && ' · shared with you'}
        </p>
      </div>

      <div
        ref={grid}
        className="album-grid"
        role="grid"
        aria-label={album.title}
        style={{ height: layout?.height ?? 0 }}
      >
        {album.items.length === 0 && (
          <div className="empty-state">
            <h2>This album is empty</h2>
            {editable && <p>Use “Add photos” to choose from your library.</p>}
          </div>
        )}
        {layout?.boxes.map((b) => {
          const item = album.items[b.index]!;
          return (
            <PhotoTile
              key={item.id}
              item={item}
              style={{ top: b.top, left: b.left, width: b.width, height: b.height }}
              selected={selected.has(item.id)}
              selecting={selected.size > 0}
              onOpen={() => setViewing(b.index)}
              onToggle={() =>
                setSelected((s) => {
                  const next = new Set(s);
                  if (next.has(item.id)) next.delete(item.id);
                  else next.add(item.id);
                  return next;
                })
              }
            />
          );
        })}
      </div>

      {viewing !== null && (
        <MediaViewer
          items={album.items}
          index={viewing}
          onIndex={setViewing}
          onClose={() => setViewing(null)}
          onChange={(id, change) =>
            setAlbum(
              (a) =>
                a && { ...a, items: a.items.map((x) => (x.id === id ? { ...x, ...change } : x)) },
            )
          }
          onRemove={() => {
            setViewing(null);
            void load();
          }}
        />
      )}
      {dialog === 'share' && (
        <ShareDialog
          target={{ type: 'media.album', id: albumId, name: album.title, kind: 'album' }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'add' && (
        <AddPhotosDialog
          spaceId={album.spaceId}
          existing={new Set(album.items.map((i) => i.id))}
          onClose={() => setDialog(null)}
          onAdd={(picked) =>
            api<{ added: number }>(`/media/albums/${albumId}/items`, {
              body: { ids: picked },
            }).then((r) => {
              setDialog(null);
              toast.show(`Added ${r.added} to “${album.title}”`);
              return load();
            })
          }
        />
      )}
      {showComments && (
        <aside
          className="details-panel"
          aria-label={`Comments on ${album.title}`}
          onKeyDown={(e) => e.key === 'Escape' && setShowComments(false)}
        >
          <div className="details-head">
            <div style={{ flex: 1, minWidth: 0 }}>
              <h2>{album.title}</h2>
              <p>Comments</p>
            </div>
            <button
              type="button"
              className="icon-btn"
              aria-label="Close comments"
              onClick={() => setShowComments(false)}
            >
              <X size={18} />
            </button>
          </div>
          <CommentsThread
            type="media.album"
            id={albumId}
            autoFocus
            onError={(m) => toast.show(m, { tone: 'error' })}
          />
        </aside>
      )}
      <ConfirmDialog
        open={dialog === 'delete'}
        title={`Delete “${album.title}”?`}
        body="Only the album is deleted. Its photos and videos stay in your library."
        confirmLabel="Delete album"
        onClose={() => setDialog(null)}
        onConfirm={() =>
          void api(`/media/albums/${albumId}`, { method: 'DELETE' }).then(() => {
            toast.show(`Deleted “${album.title}”`);
            router.push('/photos/albums');
          })
        }
      />
    </main>
  );
}

/** Pick photos from the album's library to add (searchable, newest first). */
function AddPhotosDialog({
  spaceId,
  existing,
  onClose,
  onAdd,
}: {
  spaceId: string;
  existing: Set<string>;
  onClose: () => void;
  onAdd: (ids: string[]) => Promise<unknown>;
}) {
  const [items, setItems] = useState<MediaAsset[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const fetchPage = useCallback(
    async (after: string | null, reset: boolean) => {
      const qs = new URLSearchParams({ spaceId, limit: '120' });
      if (q.trim()) qs.set('q', q.trim());
      if (after) qs.set('cursor', after);
      const page = await api<{ items: MediaAsset[]; nextCursor: string | null }>(
        `/media/timeline?${qs.toString()}`,
      );
      setItems((prev) => (reset ? page.items : [...prev, ...page.items]));
      setCursor(page.nextCursor);
    },
    [spaceId, q],
  );
  useEffect(() => {
    const t = setTimeout(() => void fetchPage(null, true), 250);
    return () => clearTimeout(t);
  }, [fetchPage]);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="Add photos" wide>
      <div className="search">
        <Search size={16} aria-hidden="true" />
        <input
          type="search"
          aria-label="Search your library"
          placeholder="Search your library"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <ul className="pick-grid" aria-label="Your library">
        {items.map((a) => {
          const already = existing.has(a.id);
          const on = picked.has(a.id);
          const src = thumbSrc(a);
          return (
            <li key={a.id}>
              <button
                type="button"
                role="checkbox"
                aria-checked={on || already}
                aria-label={`${a.title ?? a.originalName ?? 'Item'}${already ? ' (already in the album)' : ''}`}
                disabled={already}
                className="pick"
                data-on={on || undefined}
                onClick={() =>
                  setPicked((s) => {
                    const next = new Set(s);
                    if (next.has(a.id)) next.delete(a.id);
                    else next.add(a.id);
                    return next;
                  })
                }
              >
                {src ? <FadeImg src={src} /> : <span className="ph-missing" />}
                {(on || already) && (
                  <span className="pick-check">
                    <Check size={14} strokeWidth={3} />
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      {cursor && (
        <div className="actions" style={{ justifyContent: 'center' }}>
          <button
            type="button"
            className="button secondary"
            onClick={() => void fetchPage(cursor, false)}
          >
            Show more
          </button>
        </div>
      )}
      <div className="actions">
        <button
          type="button"
          className="button"
          disabled={!picked.size || busy}
          onClick={() => {
            setBusy(true);
            void onAdd([...picked]).finally(() => setBusy(false));
          }}
        >
          Add {picked.size || ''} to album
        </button>
        <button type="button" className="button secondary" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  );
}
