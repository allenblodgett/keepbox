'use client';

import { ChevronLeft, ChevronRight, Download, Play, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { justify } from '../../(app)/photos/justify';

interface PublicAsset {
  id: string;
  kind: 'photo' | 'video';
  mimeType: string;
  name: string | null;
  takenAt: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  renditions: Partial<Record<'thumb' | 'preview' | 'poster' | 'video', string>>;
}

interface PublicAlbumData {
  title: string;
  description: string | null;
  items: PublicAsset[];
}

const aspect = (a: PublicAsset) =>
  a.width && a.height ? Math.min(Math.max(a.width / a.height, 0.4), 3) : 1.5;

/**
 * A shared album, as anyone with the link sees it (CLOUD-26): a justified
 * grid, a full-screen viewer, and downloads of single originals or the whole
 * album. Everything comes through the link's own endpoints.
 */
export function PublicAlbum({
  base,
  onUnavailable,
}: {
  base: string;
  onUnavailable: (status: number) => void;
}) {
  const [album, setAlbum] = useState<PublicAlbumData | null>(null);
  const [width, setWidth] = useState(0);
  const [viewing, setViewing] = useState<number | null>(null);
  const grid = useRef<HTMLDivElement>(null);

  const unavailable = useRef(onUnavailable);
  unavailable.current = onUnavailable;
  useEffect(() => {
    void fetch(`${base}/album`, { credentials: 'same-origin' }).then(async (res) => {
      if (!res.ok) return unavailable.current(res.status);
      setAlbum((await res.json()) as PublicAlbumData);
    });
  }, [base]);

  useLayoutEffect(() => {
    const el = grid.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [album === null]);

  const layout = useMemo(
    () =>
      album && width > 0
        ? justify(album.items.map(aspect), width, { targetHeight: 240, gap: 4 })
        : null,
    [album, width],
  );
  const url = (a: PublicAsset, kind: 'thumb' | 'preview' | 'poster' | 'video') =>
    a.renditions[kind] ? `${base}/album/${a.id}/rendition/${kind}?v=${a.renditions[kind]}` : null;

  if (!album) return <p className="empty-state">Loading…</p>;

  return (
    <main className="content public-album">
      <h1 className="page-title">{album.title}</h1>
      {album.description && <p className="lede">{album.description}</p>}
      <p className="meta">
        {album.items.length.toLocaleString()} {album.items.length === 1 ? 'item' : 'items'}
      </p>
      <div
        ref={grid}
        className="album-grid"
        role="list"
        aria-label={album.title}
        style={{ height: layout?.height ?? 0 }}
      >
        {layout?.boxes.map((b) => {
          const a = album.items[b.index]!;
          const src = url(a, 'thumb');
          return (
            <div
              key={a.id}
              role="listitem"
              className="ph-tile"
              style={{ top: b.top, left: b.left, width: b.width, height: b.height }}
            >
              <button
                type="button"
                className="ph-open"
                aria-label={a.name ?? (a.kind === 'video' ? 'Video' : 'Photo')}
                onClick={() => setViewing(b.index)}
              >
                {src ? <img src={src} alt="" loading="lazy" /> : null}
                {a.kind === 'video' && (
                  <span className="ph-badge">
                    <Play size={12} fill="currentColor" />
                  </span>
                )}
              </button>
            </div>
          );
        })}
      </div>
      {viewing !== null && (
        <PublicViewer
          items={album.items}
          index={viewing}
          onIndex={setViewing}
          onClose={() => setViewing(null)}
          url={url}
          original={(a) => `${base}/album/${a.id}/original`}
        />
      )}
    </main>
  );
}

function PublicViewer({
  items,
  index,
  onIndex,
  onClose,
  url,
  original,
}: {
  items: PublicAsset[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  url: (a: PublicAsset, kind: 'thumb' | 'preview' | 'poster' | 'video') => string | null;
  original: (a: PublicAsset) => string;
}) {
  const item = items[index]!;
  const step = useCallback(
    (d: number) => {
      const next = index + d;
      if (next >= 0 && next < items.length) onIndex(next);
    },
    [index, items.length, onIndex],
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') step(1);
      else if (e.key === 'ArrowLeft') step(-1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, step]);
  const name = item.name ?? (item.kind === 'video' ? 'Video' : 'Photo');

  return (
    <div className="viewer media-viewer" role="dialog" aria-modal="true" aria-label={name}>
      <div className="viewer-bar">
        <span className="title">
          <span>{name}</span>
          <span className="counter">
            {index + 1} of {items.length}
          </span>
        </span>
        <a className="icon-btn" href={original(item)} download aria-label="Download original">
          <Download size={20} />
        </a>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
          <X size={20} />
        </button>
      </div>
      <div className="viewer-stage">
        {index > 0 && (
          <button
            type="button"
            className="viewer-nav prev"
            aria-label="Previous"
            onClick={() => step(-1)}
          >
            <ChevronLeft size={28} />
          </button>
        )}
        {item.kind === 'video' ? (
          <video
            key={item.id}
            src={url(item, 'video') ?? `${original(item)}?inline=true`}
            poster={url(item, 'poster') ?? undefined}
            controls
            autoPlay
            playsInline
          />
        ) : (
          <img key={item.id} src={url(item, 'preview') ?? url(item, 'thumb') ?? ''} alt={name} />
        )}
        {index < items.length - 1 && (
          <button
            type="button"
            className="viewer-nav next"
            aria-label="Next"
            onClick={() => step(1)}
          >
            <ChevronRight size={28} />
          </button>
        )}
      </div>
    </div>
  );
}
