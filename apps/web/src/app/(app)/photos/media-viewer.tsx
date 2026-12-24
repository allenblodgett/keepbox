'use client';

import {
  Archive,
  ArchiveRestore,
  ChevronLeft,
  ChevronRight,
  Download,
  FolderOpen,
  Heart,
  ImagePlus,
  Info,
  MapPin,
  Pencil,
  Star,
  Trash2,
  UserX,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useToast } from '../../../components/ui';
import { api } from '../../../lib/api';
import { CommentsThread } from '../../../components/comments';
import { formatSize } from '../files/format';
import { AddToAlbumDialog } from './add-to-album';
import {
  faceUrl,
  originalUrl,
  videoSrc,
  viewSrc,
  type Face,
  type MediaAsset,
  type MediaDetail,
  type Person,
} from './types';

const canEdit = (role: MediaDetail['role'] | undefined) => role === 'editor' || role === 'owner';

/** "Thu, Jul 4, 2024, 6:30 PM (UTC−06:00)": the wall-clock time where it was taken. */
function takenLabel(d: MediaDetail) {
  if (!d.takenAt) return null;
  const at = new Date(d.takenAt);
  if (d.takenTz) {
    const sign = d.takenTz.startsWith('-') ? -1 : 1;
    const [h, m] = d.takenTz.slice(1).split(':').map(Number) as [number, number];
    const local = new Date(at.getTime() + sign * (h * 60 + m) * 60_000);
    return `${local.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short', timeZone: 'UTC' })} (UTC${d.takenTz.replace('-', '−')})`;
  }
  return at.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short', timeZone: 'UTC' });
}

/**
 * Full-screen photo and video viewer for the library (CLOUD-25), with an
 * info panel: when and where, camera, title and caption, rating, tags and
 * albums. Arrow keys step, I toggles info, F favorites, Esc closes.
 */
export function MediaViewer({
  items,
  index,
  onIndex,
  onClose,
  onChange,
  onRemove,
}: {
  items: MediaAsset[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  /** An item changed (favorite, rating…): update grids. */
  onChange: (id: string, change: Partial<MediaAsset>) => void;
  /** An item left this view (trashed, archived). */
  onRemove: (id: string, why: 'trash' | 'archive' | 'unarchive') => void;
}) {
  const item = items[index];
  const [detail, setDetail] = useState<MediaDetail | null>(null);
  const [info, setInfo] = useState(() => {
    try {
      // A link from a comment notification asks for the info panel (CLOUD-48).
      if (new URLSearchParams(window.location.search).get('info') === '1') return true;
      return localStorage.getItem('cloud.photos.info') === '1';
    } catch {
      return false;
    }
  });
  const touch = useRef<number | null>(null);
  const toast = useToast();
  const [album, setAlbum] = useState(false);
  const [faces, setFaces] = useState<Face[]>([]);
  /** The face being pointed at in the info panel, outlined on the picture. */
  const [hoverFace, setHoverFace] = useState<string | null>(null);

  const load = useCallback(async (id: string) => {
    try {
      setDetail(await api<MediaDetail>(`/media/assets/${id}`));
    } catch {
      setDetail(null);
    }
  }, []);

  const loadFaces = useCallback(async (id: string) => {
    try {
      setFaces(await api<Face[]>(`/media/assets/${id}/faces`));
    } catch {
      setFaces([]);
    }
  }, []);

  useEffect(() => {
    setDetail(null);
    setFaces([]);
    if (item) {
      void load(item.id);
      void loadFaces(item.id);
    }
  }, [item, load, loadFaces]);

  // Preload neighbours so stepping feels instant.
  useEffect(() => {
    for (const n of [items[index + 1], items[index - 1]]) {
      const src = n && n.kind === 'photo' ? viewSrc(n) : null;
      if (src) new Image().src = src;
    }
  }, [items, index]);

  const step = useCallback(
    (d: number) => {
      const next = index + d;
      if (next >= 0 && next < items.length) onIndex(next);
    },
    [index, items.length, onIndex],
  );

  const toggleInfo = useCallback(() => {
    setInfo((v) => {
      try {
        localStorage.setItem('cloud.photos.info', v ? '0' : '1');
      } catch {
        // per-browser preference only
      }
      return !v;
    });
  }, []);

  const favorite = useCallback(async () => {
    if (!item) return;
    const on = !item.favorite;
    await api(`/media/assets/${item.id}/favorite`, { method: on ? 'PUT' : 'DELETE' });
    onChange(item.id, { favorite: on });
  }, [item, onChange]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select')) return;
      // A dialog on top (add to album) handles its own keys.
      if (document.querySelector('.dialog')) return;
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') step(1);
      else if (e.key === 'ArrowLeft') step(-1);
      else if (e.key === 'i') toggleInfo();
      else if (e.key === 'f') void favorite();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, step, toggleInfo, favorite]);

  if (!item) return null;
  const src = item.kind === 'photo' ? viewSrc(item) : null;
  const name = item.title ?? item.originalName ?? (item.kind === 'video' ? 'Video' : 'Photo');
  const editable = canEdit(detail?.role);

  async function act(path: string, why: 'trash' | 'archive' | 'unarchive') {
    if (!item) return;
    if (why === 'trash') await api(path, { body: { ids: [item.id] } });
    else
      await api(`/media/assets/${item.id}`, {
        method: 'PATCH',
        body: { archived: why === 'archive' },
      });
    onRemove(item.id, why);
  }

  return (
    <div
      className="viewer media-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={name}
      data-info={info || undefined}
    >
      <div className="viewer-bar">
        <span className="title">
          <span>{name}</span>
          <span className="counter">
            {index + 1} of {items.length}
          </span>
        </span>
        <button
          type="button"
          className="icon-btn"
          aria-label={item.favorite ? 'Remove from favorites' : 'Add to favorites'}
          aria-pressed={item.favorite}
          onClick={() => void favorite()}
        >
          <Heart size={20} fill={item.favorite ? 'currentColor' : 'none'} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="Add to album"
          title="Add to album"
          onClick={() => setAlbum(true)}
        >
          <ImagePlus size={20} />
        </button>
        <a className="icon-btn" href={originalUrl(item)} download aria-label="Download original">
          <Download size={20} />
        </a>
        {editable && !item.archived && (
          <button
            type="button"
            className="icon-btn"
            aria-label="Archive"
            title="Archive (hide from the timeline)"
            onClick={() => void act('', 'archive')}
          >
            <Archive size={20} />
          </button>
        )}
        {editable && item.archived && (
          <button
            type="button"
            className="icon-btn"
            aria-label="Unarchive"
            onClick={() => void act('', 'unarchive')}
          >
            <ArchiveRestore size={20} />
          </button>
        )}
        {editable && (
          <button
            type="button"
            className="icon-btn"
            aria-label="Move to trash"
            onClick={() => void act('/media/assets/trash', 'trash')}
          >
            <Trash2 size={20} />
          </button>
        )}
        <button
          type="button"
          className="icon-btn"
          aria-label="Info"
          aria-pressed={info}
          onClick={toggleInfo}
        >
          <Info size={20} />
        </button>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
          <X size={20} />
        </button>
      </div>

      <div
        className="viewer-stage"
        onTouchStart={(e) => (touch.current = e.touches[0]?.clientX ?? null)}
        onTouchEnd={(e) => {
          const start = touch.current;
          const end = e.changedTouches[0]?.clientX;
          if (start !== null && end !== undefined && Math.abs(end - start) > 50)
            step(end < start ? 1 : -1);
          touch.current = null;
        }}
      >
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
            src={videoSrc(item)}
            controls
            autoPlay
            playsInline
            poster={
              item.renditions.poster
                ? `/api/v1/media/assets/${item.id}/rendition/poster?v=${item.renditions.poster}`
                : undefined
            }
          />
        ) : src ? (
          <span className="viewer-photo" key={item.id}>
            <img src={src} alt={name} />
            {faces
              .filter((f) => f.id === hoverFace)
              .map((f) => (
                <span
                  key={f.id}
                  className="face-box"
                  aria-hidden="true"
                  style={{
                    left: `${f.box.x * 100}%`,
                    top: `${f.box.y * 100}%`,
                    width: `${f.box.w * 100}%`,
                    height: `${f.box.h * 100}%`,
                  }}
                />
              ))}
          </span>
        ) : (
          <div className="viewer-fallback">
            <p>
              No preview yet. It’s still being prepared, or this format can’t be shown in a browser.
            </p>
            <a className="button" href={originalUrl(item)} download>
              <Download size={16} /> Download original
            </a>
          </div>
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

      {info && (
        <aside
          className="info-panel"
          aria-label="Details"
          onClickCapture={(e) => {
            // A link to the page already open behind the viewer (a person's
            // name, from that person's photos) only needs the viewer closed.
            const a = (e.target as Element).closest('a[href]');
            if (!a) return;
            const to = new URL((a as HTMLAnchorElement).href);
            if (to.pathname + to.search === location.pathname + location.search) onClose();
          }}
        >
          {detail ? (
            <InfoPanel
              detail={detail}
              editable={editable}
              faces={faces}
              onFacesChanged={() => void loadFaces(detail.id)}
              onHoverFace={setHoverFace}
              onSaved={(d) => {
                setDetail(d);
                onChange(d.id, { title: d.title, rating: d.rating });
              }}
            />
          ) : (
            <p className="meta">Loading…</p>
          )}
        </aside>
      )}
      {album && (
        <AddToAlbumDialog
          assets={[item]}
          onClose={() => setAlbum(false)}
          onDone={(message) => {
            setAlbum(false);
            toast.show(message);
            void load(item.id);
          }}
        />
      )}
    </div>
  );
}

function InfoPanel({
  detail,
  editable,
  faces,
  onFacesChanged,
  onHoverFace,
  onSaved,
}: {
  detail: MediaDetail;
  editable: boolean;
  faces: Face[];
  onFacesChanged: () => void;
  onHoverFace: (faceId: string | null) => void;
  onSaved: (d: MediaDetail) => void;
}) {
  const [title, setTitle] = useState(detail.title ?? '');
  const [description, setDescription] = useState(detail.description ?? '');
  const [tagInput, setTagInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const taken = takenLabel(detail);
  const c = detail.camera;
  const exposure = [
    c.fNumber && `ƒ/${c.fNumber}`,
    c.exposureTime && `${c.exposureTime}s`,
    c.focalLength && `${Math.round(c.focalLength)}mm`,
    c.iso && `ISO ${c.iso}`,
  ].filter(Boolean);
  const place = [detail.location?.city, detail.location?.country].filter(Boolean).join(', ');

  async function refresh() {
    onSaved(await api<MediaDetail>(`/media/assets/${detail.id}`));
  }
  async function patch(body: Record<string, unknown>) {
    try {
      await api(`/media/assets/${detail.id}`, { method: 'PATCH', body });
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  }
  async function setTags(names: string[]) {
    await api(`/media/assets/${detail.id}/tags`, { method: 'PUT', body: { names } });
    await refresh();
  }

  return (
    <div className="info">
      {error && <div className="alert error">{error}</div>}
      {editable ? (
        <form
          className="info-edit"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void patch({ title: title || null, description: description || null });
          }}
        >
          <label htmlFor="info-title" className="sr-only">
            Title
          </label>
          <input
            id="info-title"
            type="text"
            placeholder="Add a title"
            value={title}
            maxLength={200}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => title !== (detail.title ?? '') && void patch({ title: title || null })}
          />
          <label htmlFor="info-description" className="sr-only">
            Description
          </label>
          <textarea
            id="info-description"
            placeholder="Add a description"
            rows={2}
            value={description}
            maxLength={5000}
            onChange={(e) => setDescription(e.target.value)}
            onBlur={() =>
              description !== (detail.description ?? '') &&
              void patch({ description: description || null })
            }
          />
        </form>
      ) : (
        <>
          {detail.title && <h2 className="info-title">{detail.title}</h2>}
          {detail.description && <p>{detail.description}</p>}
        </>
      )}

      <div className="stars" role="radiogroup" aria-label="Rating">
        {[1, 2, 3, 4, 5].map((n) => (
          <button
            key={n}
            type="button"
            role="radio"
            aria-checked={detail.rating === n}
            aria-label={`${n} star${n === 1 ? '' : 's'}`}
            disabled={!editable}
            className={n <= detail.rating ? 'on' : undefined}
            onClick={() => void patch({ rating: detail.rating === n ? 0 : n })}
          >
            <Star size={18} fill={n <= detail.rating ? 'currentColor' : 'none'} />
          </button>
        ))}
      </div>

      <dl className="info-facts">
        {taken && (
          <div>
            <dt>Taken</dt>
            <dd>{taken}</dd>
          </div>
        )}
        {(c.make || c.model) && (
          <div>
            <dt>Camera</dt>
            <dd>
              {c.model?.startsWith(c.make ?? '\u0000')
                ? c.model
                : [c.make, c.model].filter(Boolean).join(' ')}
              {c.lens && <small>{c.lens}</small>}
              {exposure.length > 0 && <small>{exposure.join(' · ')}</small>}
            </dd>
          </div>
        )}
        {detail.location && (
          <div>
            <dt>Place</dt>
            <dd>
              <MapPin size={14} /> {place || 'Location recorded'}
              {detail.location.latitude !== null && detail.location.longitude !== null && (
                <small>
                  {detail.location.latitude.toFixed(4)}, {detail.location.longitude.toFixed(4)} ·{' '}
                  <a
                    href={`https://www.openstreetmap.org/?mlat=${detail.location.latitude}&mlon=${detail.location.longitude}#map=13/${detail.location.latitude}/${detail.location.longitude}`}
                    target="_blank"
                    rel="noreferrer noopener"
                  >
                    Open in OpenStreetMap
                  </a>
                </small>
              )}
            </dd>
          </div>
        )}
        <div>
          <dt>File</dt>
          <dd>
            {detail.originalName ?? '—'}
            <small>
              {[
                detail.width && detail.height && `${detail.width} × ${detail.height}`,
                formatSize(detail.sizeBytes),
                detail.mimeType,
              ]
                .filter(Boolean)
                .join(' · ')}
            </small>
            {detail.source && (
              <small>
                <Link
                  href={`/files?space=${detail.source.spaceId}${detail.source.parentId ? `&folder=${detail.source.parentId}` : ''}`}
                >
                  <FolderOpen size={12} /> Show in Files
                </Link>
              </small>
            )}
          </dd>
        </div>
        {detail.metadataStatus === 'pending' && (
          <div>
            <dt>Details</dt>
            <dd className="meta">Still being read…</dd>
          </div>
        )}
      </dl>

      {faces.length > 0 && (
        <FacesSection
          spaceId={detail.spaceId}
          faces={faces}
          editable={editable}
          onChanged={onFacesChanged}
          onHover={onHoverFace}
          onError={setError}
        />
      )}

      <div className="info-section">
        <h3>Tags</h3>
        <ul className="tag-list">
          {detail.tags.map((t) => (
            <li key={t.id} className="chip small">
              <Link href={`/photos?tag=${t.id}`}>{t.name}</Link>
              {editable && (
                <button
                  type="button"
                  aria-label={`Remove tag ${t.name}`}
                  onClick={() =>
                    void setTags(detail.tags.filter((x) => x.id !== t.id).map((x) => x.name))
                  }
                >
                  ×
                </button>
              )}
            </li>
          ))}
        </ul>
        {editable && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const name = tagInput.trim();
              if (!name) return;
              setTagInput('');
              void setTags([...detail.tags.map((t) => t.name), name]);
            }}
          >
            <label htmlFor="add-tag" className="sr-only">
              Add a tag
            </label>
            <input
              id="add-tag"
              type="text"
              placeholder="Add a tag"
              maxLength={50}
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
            />
          </form>
        )}
      </div>

      <div className="info-section">
        <h3>Comments</h3>
        <CommentsThread key={detail.id} type="media.asset" id={detail.id} onError={setError} />
      </div>

      {detail.albums.length > 0 && (
        <div className="info-section">
          <h3>In albums</h3>
          <ul className="album-links">
            {detail.albums.map((a) => (
              <li key={a.id}>
                <Link href={`/photos/albums/${a.id}`}>{a.title}</Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * The people in this picture (CLOUD-44): each face, who it is, and (for
 * editors) naming it or saying it's not that person. Pointing at a face
 * outlines it on the picture.
 */
function FacesSection({
  spaceId,
  faces,
  editable,
  onChanged,
  onHover,
  onError,
}: {
  spaceId: string;
  faces: Face[];
  editable: boolean;
  onChanged: () => void;
  onHover: (faceId: string | null) => void;
  onError: (message: string) => void;
}) {
  const [naming, setNaming] = useState<string | null>(null);
  const run = (p: Promise<unknown>) =>
    p.then(onChanged, (err: Error) => onError(err.message)).finally(() => setNaming(null));
  const assign = (faceId: string, to: { personId: string } | { name: string }) =>
    void run(api(`/media/faces/${faceId}/person`, { method: 'PUT', body: to }));

  return (
    <div className="info-section">
      <h3>People</h3>
      <ul className="face-list">
        {faces.map((f) => (
          <li
            key={f.id}
            onMouseEnter={() => onHover(f.id)}
            onMouseLeave={() => onHover(null)}
            onFocus={() => onHover(f.id)}
            onBlur={() => onHover(null)}
          >
            {f.personId ? (
              <Link
                href={`/photos/people/${f.personId}`}
                tabIndex={-1}
                aria-hidden="true"
                title={f.personName ? `Show ${f.personName}’s photos` : 'Show this person’s photos'}
              >
                <img className="face-thumb" src={faceUrl(f.id, 96)} alt="" width={40} height={40} />
              </Link>
            ) : (
              <img className="face-thumb" src={faceUrl(f.id, 96)} alt="" width={40} height={40} />
            )}
            {naming === f.id ? (
              <PersonPicker
                spaceId={spaceId}
                exclude={f.personId}
                onPick={(to) => assign(f.id, to)}
                onCancel={() => setNaming(null)}
              />
            ) : f.personName ? (
              <Link
                className="grow face-name"
                href={`/photos/people/${f.personId}`}
                title={`Show ${f.personName}’s photos`}
              >
                {f.personName}
                <ChevronRight size={14} aria-hidden="true" />
              </Link>
            ) : editable ? (
              <button type="button" className="link-btn grow" onClick={() => setNaming(f.id)}>
                {f.personId ? 'Name this person' : 'Add a name'}
              </button>
            ) : (
              <span className="grow meta">Unknown</span>
            )}
            {editable && f.personName && naming !== f.id && (
              <button
                type="button"
                className="icon-btn small"
                aria-label={`Change who ${f.personName} is`}
                title="Someone else"
                onClick={() => setNaming(f.id)}
              >
                <Pencil size={16} />
              </button>
            )}
            {editable && f.personId && naming !== f.id && (
              <button
                type="button"
                className="icon-btn small"
                aria-label={f.personName ? `Not ${f.personName}` : 'Not this person'}
                title={f.personName ? `Not ${f.personName}` : 'Not this person'}
                onClick={() =>
                  void run(api(`/media/faces/${f.id}/not`, { body: { personId: f.personId } }))
                }
              >
                <UserX size={16} />
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * "Who is this?": type to filter the people already named in the library
 * (with their faces) and pick one, or use what you typed as a new name.
 * Arrow keys move, Enter picks, Escape cancels.
 */
function PersonPicker({
  spaceId,
  exclude,
  onPick,
  onCancel,
}: {
  spaceId: string;
  exclude: string | null;
  onPick: (to: { personId: string } | { name: string }) => void;
  onCancel: () => void;
}) {
  const [people, setPeople] = useState<Person[]>([]);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const listId = `people-options-${spaceId}`;

  useEffect(() => {
    api<Person[]>(`/media/people?spaceId=${spaceId}`).then(
      (list) => setPeople(list.filter((p) => p.name && p.id !== exclude)),
      () => setPeople([]),
    );
  }, [spaceId, exclude]);

  const q = text.trim().toLowerCase();
  const matches = people
    .filter((p) => !q || p.name!.toLowerCase().includes(q))
    .sort(
      (a, b) =>
        Number(!a.name!.toLowerCase().startsWith(q)) - Number(!b.name!.toLowerCase().startsWith(q)),
    )
    .slice(0, 8);
  const exact = matches.some((p) => p.name!.toLowerCase() === q);
  type Option = { kind: 'person'; person: Person } | { kind: 'new'; name: string };
  const options: Option[] = [
    ...matches.map((person) => ({ kind: 'person' as const, person })),
    ...(q && !exact ? [{ kind: 'new' as const, name: text.trim() }] : []),
  ];
  const pick = (o: Option | undefined) => {
    if (!o) return;
    onPick(o.kind === 'person' ? { personId: o.person.id } : { name: o.name });
  };

  return (
    <div className="person-picker grow">
      <label htmlFor={`${listId}-input`} className="sr-only">
        Who is this?
      </label>
      <input
        id={`${listId}-input`}
        type="text"
        role="combobox"
        aria-expanded={options.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={
          options.length ? `${listId}-${Math.min(active, options.length - 1)}` : undefined
        }
        autoFocus
        autoComplete="off"
        placeholder="Who is this?"
        maxLength={100}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onCancel();
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive((a) => Math.min(a + 1, options.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            pick(options[Math.min(active, options.length - 1)]);
          }
        }}
      />
      {options.length > 0 && (
        <ul className="person-options" role="listbox" id={listId} aria-label="People">
          {options.map((o, i) => (
            <li
              key={o.kind === 'person' ? o.person.id : 'new'}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === Math.min(active, options.length - 1)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(o)}
              onMouseEnter={() => setActive(i)}
            >
              {o.kind === 'person' ? (
                <>
                  {o.person.coverFaceId ? (
                    <img
                      className="face-thumb small"
                      src={faceUrl(o.person.coverFaceId, 64)}
                      alt=""
                    />
                  ) : (
                    <span className="face-thumb small" />
                  )}
                  <span className="grow">{o.person.name}</span>
                  <small className="meta">{o.person.photoCount}</small>
                </>
              ) : (
                <>
                  <span className="face-thumb small new" aria-hidden="true">
                    +
                  </span>
                  <span className="grow">New person “{o.name}”</span>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
