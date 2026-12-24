'use client';

import {
  Archive,
  ArchiveRestore,
  Download,
  FolderDown,
  FolderUp,
  Heart,
  ImagePlus,
  Images,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Dialog, useToast } from '../../../components/ui';
import { api } from '../../../lib/api';
import { idParam } from '../../../lib/ids';
import { useLive } from '../../../lib/realtime';
import { postDownload } from '../../../lib/download';
import { ConfirmDialog } from '../files/dialogs';
import { UploadPanel } from '../files/upload-panel';
import { PHOTO_ACCEPT, usePhotoUploads } from './photo-uploads';
import { AddToAlbumDialog } from './add-to-album';
import { albumTitle, fromDrop, fromPicker, isPhotoFile, type PickedFile } from './folder-import';
import { MediaViewer } from './media-viewer';
import { Timeline, type TimelineHandle } from './timeline';
import type { MediaAsset, TimelineFilter } from './types';

export type LibraryMode = 'timeline' | 'favorites' | 'archive' | 'trash';

const TITLES: Record<LibraryMode, string> = {
  timeline: 'Photos',
  favorites: 'Favorites',
  archive: 'Archive',
  trash: 'Trash',
};

/**
 * One library view (CLOUD-25): the timeline, favorites, archive or trash,
 * with search, filters, selection and the viewer. Click opens, the
 * checkbox (or Shift-click once selecting) selects, as in Files.
 */
export function LibraryView({
  mode,
  empty,
  personId,
  heading,
}: {
  mode: LibraryMode;
  empty: ReactNode;
  /** Only pictures this person is in (a person's page, CLOUD-44). */
  personId?: string;
  /** Replaces the page title (a person's name and actions). */
  heading?: ReactNode;
}) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const toast = useToast();
  const timeline = useRef<TimelineHandle>(null);
  const [spaces, setSpaces] = useState<{ id: string; name: string; kind: string }[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<number | null>(null);
  const [viewing, setViewing] = useState<{ items: MediaAsset[]; index: number } | null>(null);
  const [dialog, setDialog] = useState<'album' | 'delete' | null>(null);
  const [query, setQuery] = useState(params.get('q') ?? '');
  const [dropping, setDropping] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);
  /** Folders picked or dropped, waiting for "make albums?" (CLOUD-26). */
  const [folderImport, setFolderImport] = useState<{ files: PickedFile[]; skipped: number } | null>(
    null,
  );
  const uploads = usePhotoUploads(
    useCallback(
      (message?: string) => {
        timeline.current?.reload();
        if (message) toast.show(message);
      },
      [toast],
    ),
  );

  const filter: TimelineFilter = {
    spaceId: idParam(params.get('space')) ?? undefined,
    kind: (params.get('kind') as 'photo' | 'video' | null) ?? undefined,
    q: params.get('q') ?? undefined,
    place: params.get('place') ?? undefined,
    tagId: idParam(params.get('tag')) ?? undefined,
    personId,
    favorites: mode === 'favorites' || undefined,
    archived: mode === 'archive' || undefined,
    trashed: mode === 'trash' || undefined,
  };

  // Uploads from other devices, finished thumbnails and edits elsewhere appear by themselves.
  useLive(
    (filter.spaceId ? [filter.spaceId] : spaces.map((sp) => sp.id)).map((id) => `library:${id}`),
    () => timeline.current?.refresh(),
    2_000,
  );

  useEffect(() => {
    api<{ id: string; name: string; kind: string }[]>('/spaces').then(setSpaces, () => {});
  }, []);

  // Search as you type (debounced), kept in the URL so it survives reloads and back.
  useEffect(() => {
    const t = setTimeout(() => {
      const current = params.get('q') ?? '';
      if (query.trim() === current) return;
      const next = new URLSearchParams(params);
      if (query.trim()) next.set('q', query.trim());
      else next.delete('q');
      router.replace(`${pathname}${next.size ? `?${next.toString()}` : ''}`);
    }, 300);
    return () => clearTimeout(t);
  }, [query]);

  // `?open=<id>` opens one picture straight away (from People's "See the photo").
  const openId = idParam(params.get('open'));
  const listParams = new URLSearchParams(params);
  listParams.delete('open');
  const listKey = listParams.toString();

  useEffect(() => setSelected(new Set()), [listKey]);

  useEffect(() => {
    if (!openId) return;
    api<MediaAsset>(`/media/assets/${openId}`).then(
      (asset) => setViewing({ items: [asset], index: 0 }),
      (err: Error) => toast.show(err.message),
    );
  }, [openId]);

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    router.replace(`${pathname}${next.size ? `?${next.toString()}` : ''}`);
  };

  const toggle = useCallback(
    (item: MediaAsset, index: number, range: boolean) => {
      setSelected((prev) => {
        const next = new Set(prev);
        if (range && anchor !== null) {
          const all = timeline.current?.items() ?? [];
          const [a, b] = anchor < index ? [anchor, index] : [index, anchor];
          for (const x of all.slice(a, b + 1)) next.add(x.id);
        } else if (next.has(item.id)) next.delete(item.id);
        else next.add(item.id);
        return next;
      });
      setAnchor(index);
    },
    [anchor],
  );

  // Uploads go to the library being shown, or your own.
  const uploadSpace = filter.spaceId ?? spaces.find((s) => s.kind === 'personal')?.id;
  const canUpload = mode === 'timeline' && !personId && !!uploadSpace;
  const upload = (files: File[]) => {
    if (uploadSpace && files.length) uploads.start(files, uploadSpace);
  };
  /** Files with their folders: loose files go straight up; folders ask about albums first. */
  const uploadPicked = (picked: PickedFile[]) => {
    const media = picked.filter((p) => isPhotoFile(p.file));
    if (!media.some((p) => p.folder)) return upload(media.map((p) => p.file));
    setFolderImport({ files: media, skipped: picked.length - media.length });
  };

  const ids = [...selected];
  const done = (message: string, remove = true) => {
    if (remove) timeline.current?.remove(ids);
    setSelected(new Set());
    toast.show(message);
  };
  const n = ids.length;
  const plural = `${n} item${n === 1 ? '' : 's'}`;

  const bulk = {
    favorite: async () => {
      for (const id of ids) {
        await api(`/media/assets/${id}/favorite`, { method: 'PUT' });
        timeline.current?.patch(id, { favorite: true });
      }
      done(`Added ${plural} to favorites`, false);
    },
    archive: async (on: boolean) => {
      for (const id of ids)
        await api(`/media/assets/${id}`, { method: 'PATCH', body: { archived: on } });
      done(on ? `Archived ${plural}` : `Restored ${plural} to the timeline`);
    },
    trash: async () => {
      await api('/media/assets/trash', { body: { ids } });
      done(`Moved ${plural} to the trash`);
    },
    restore: async () => {
      await api('/media/assets/restore', { body: { ids } });
      done(`Restored ${plural}`);
    },
    remove: async () => {
      await api('/media/assets/delete', { body: { ids } });
      done(`Deleted ${plural} for good`);
    },
  };
  const run = (p: Promise<unknown>) => p.catch((err: Error) => toast.show(err.message));

  return (
    <main
      className="explorer photos-page"
      {...(canUpload && {
        onDragOver: (e: React.DragEvent) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setDropping(true);
          }
        },
        onDragLeave: (e: React.DragEvent) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
        },
        onDrop: (e: React.DragEvent) => {
          e.preventDefault();
          setDropping(false);
          // Dropped folders are walked into; their structure can become albums.
          void fromDrop(e.dataTransfer.items).then(uploadPicked, () =>
            upload([...e.dataTransfer.files]),
          );
        },
      })}
    >
      <div className="explorer-header">
        <div className="header-row">
          {n > 0 ? (
            <div className="selection-bar" role="toolbar" aria-label="Selection">
              <button
                type="button"
                className="icon-btn"
                aria-label="Clear selection"
                onClick={() => setSelected(new Set())}
              >
                <X size={18} />
              </button>
              <strong>{n} selected</strong>
              <span className="grow" />
              {mode === 'trash' ? (
                <>
                  <button
                    type="button"
                    className="button ghost"
                    onClick={() => void run(bulk.restore())}
                  >
                    <RotateCcw size={16} /> Restore
                  </button>
                  <button
                    type="button"
                    className="button danger"
                    onClick={() => setDialog('delete')}
                  >
                    <Trash2 size={16} /> Delete for good
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="button ghost" onClick={() => setDialog('album')}>
                    <ImagePlus size={16} /> Add to album
                  </button>
                  <button
                    type="button"
                    className="button ghost"
                    title="Download the originals (with your titles, ratings and tags as XMP sidecars)"
                    onClick={() => {
                      postDownload('/api/v1/media/export', { ids: ids.join(',') });
                      toast.show(`Preparing ${plural} for download…`);
                    }}
                  >
                    <Download size={16} /> Download
                  </button>
                  {mode !== 'favorites' && (
                    <button
                      type="button"
                      className="button ghost"
                      onClick={() => void run(bulk.favorite())}
                    >
                      <Heart size={16} /> Favorite
                    </button>
                  )}
                  {mode === 'archive' ? (
                    <button
                      type="button"
                      className="button ghost"
                      onClick={() => void run(bulk.archive(false))}
                    >
                      <ArchiveRestore size={16} /> Unarchive
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="button ghost"
                      onClick={() => void run(bulk.archive(true))}
                    >
                      <Archive size={16} /> Archive
                    </button>
                  )}
                  <button
                    type="button"
                    className="button ghost"
                    onClick={() => void run(bulk.trash())}
                  >
                    <Trash2 size={16} /> Trash
                  </button>
                </>
              )}
            </div>
          ) : (
            <>
              {heading ?? <h1 className="page-title">{TITLES[mode]}</h1>}
              {filter.place && (
                <span className="chip">
                  {filter.place}
                  <button
                    type="button"
                    aria-label="Clear place"
                    onClick={() => setParam('place', null)}
                  >
                    ×
                  </button>
                </span>
              )}
              {filter.tagId && (
                <span className="chip">
                  Tag
                  <button
                    type="button"
                    aria-label="Clear tag"
                    onClick={() => setParam('tag', null)}
                  >
                    ×
                  </button>
                </span>
              )}
              <span className="grow" />
              {mode === 'timeline' && !personId && uploadSpace && (
                <a
                  className="icon-btn"
                  href={`/api/v1/media/libraries/${uploadSpace}/export`}
                  download
                  aria-label="Export library"
                  title="Export this library: originals by year and month, XMP sidecars and an album list"
                >
                  <FolderDown size={18} />
                </a>
              )}
              {canUpload && (
                <button
                  type="button"
                  className="button ghost"
                  onClick={() => folderPicker.current?.click()}
                >
                  <FolderUp size={16} /> Upload folder
                </button>
              )}
              {canUpload && (
                <button type="button" className="button" onClick={() => picker.current?.click()}>
                  <Upload size={16} /> Upload
                </button>
              )}
              {mode === 'timeline' && !personId && (
                <div className="search small">
                  <Search size={16} aria-hidden="true" />
                  <input
                    type="search"
                    aria-label="Search photos"
                    placeholder="Search names, places, tags…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </div>
              )}
              <label htmlFor="kind-filter" className="sr-only">
                Show
              </label>
              <select
                id="kind-filter"
                className="select"
                value={filter.kind ?? ''}
                onChange={(e) => setParam('kind', e.target.value || null)}
              >
                <option value="">Photos and videos</option>
                <option value="photo">Photos only</option>
                <option value="video">Videos only</option>
              </select>
              {spaces.length > 1 && (
                <>
                  <label htmlFor="space-filter" className="sr-only">
                    Library
                  </label>
                  <select
                    id="space-filter"
                    className="select"
                    value={filter.spaceId ?? ''}
                    onChange={(e) => setParam('space', e.target.value || null)}
                  >
                    <option value="">All libraries</option>
                    {spaces.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.kind === 'personal' ? 'My library' : s.name}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </>
          )}
        </div>
        {mode === 'trash' && (
          <p className="meta" style={{ margin: 0 }}>
            Items in the trash are deleted for good after the retention period.
          </p>
        )}
      </div>

      <Timeline
        key={`${mode}-${listKey}`}
        ref={timeline}
        filter={filter}
        selected={selected}
        onToggle={toggle}
        onOpen={(item) => {
          const items = timeline.current?.items() ?? [item];
          setViewing({
            items,
            index: Math.max(
              0,
              items.findIndex((x) => x.id === item.id),
            ),
          });
        }}
        empty={
          <div className="empty-state">
            <Images size={56} strokeWidth={1.2} />
            {empty}
          </div>
        }
      />

      <input
        ref={picker}
        type="file"
        multiple
        hidden
        accept={PHOTO_ACCEPT}
        onChange={(e) => {
          upload([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
      <input
        ref={folderPicker}
        type="file"
        multiple
        hidden
        aria-label="Upload a folder"
        {...{ webkitdirectory: '' }}
        onChange={(e) => {
          uploadPicked(fromPicker([...(e.target.files ?? [])]));
          e.target.value = '';
        }}
      />
      {folderImport && uploadSpace && (
        <FolderImportDialog
          files={folderImport.files}
          skipped={folderImport.skipped}
          onClose={() => setFolderImport(null)}
          onImport={(albumPerFolder) => {
            uploads.start(folderImport.files, uploadSpace, { albumPerFolder });
            setFolderImport(null);
          }}
        />
      )}
      {dropping && (
        <div className="drop-overlay photos-drop">
          Drop photos and videos to add them to your library
        </div>
      )}
      <UploadPanel uploads={uploads.uploads} onClear={uploads.clear} />
      {viewing && (
        <MediaViewer
          items={viewing.items}
          index={viewing.index}
          onIndex={(index) => setViewing({ ...viewing, index })}
          onClose={() => {
            setViewing(null);
            if (openId) setParam('open', null);
          }}
          onChange={(id, change) => {
            timeline.current?.patch(id, change);
            setViewing(
              (v) =>
                v && { ...v, items: v.items.map((x) => (x.id === id ? { ...x, ...change } : x)) },
            );
          }}
          onRemove={(id, why) => {
            timeline.current?.remove([id]);
            toast.show(
              why === 'trash'
                ? 'Moved to the trash'
                : why === 'archive'
                  ? 'Archived'
                  : 'Back in the timeline',
            );
            setViewing((v) => {
              if (!v) return v;
              const items = v.items.filter((x) => x.id !== id);
              return items.length ? { items, index: Math.min(v.index, items.length - 1) } : null;
            });
          }}
        />
      )}
      {dialog === 'album' && (
        <AddToAlbumDialog
          assets={(timeline.current?.items() ?? []).filter((a) => selected.has(a.id))}
          onClose={() => setDialog(null)}
          onDone={(message) => {
            setDialog(null);
            done(message, false);
          }}
        />
      )}
      <ConfirmDialog
        open={dialog === 'delete'}
        title={`Delete ${plural} for good?`}
        body="They’re removed from the library and every album. Files in your Files area aren’t affected. This can’t be undone."
        confirmLabel="Delete for good"
        onClose={() => setDialog(null)}
        onConfirm={() => {
          setDialog(null);
          void run(bulk.remove());
        }}
      />
    </main>
  );
}

/** "Upload these folders?" with the option of one album per folder (CLOUD-26). */
function FolderImportDialog({
  files,
  skipped,
  onClose,
  onImport,
}: {
  files: PickedFile[];
  skipped: number;
  onClose: () => void;
  onImport: (albumPerFolder: boolean) => void;
}) {
  const [albums, setAlbums] = useState(true);
  const folders = [...new Set(files.filter((f) => f.folder).map((f) => albumTitle(f.folder)))];
  const top = [...new Set(files.map((f) => f.folder.split('/')[0]).filter(Boolean))];
  const n = files.length;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={top.length === 1 ? `Upload “${top[0]}”` : `Upload ${top.length} folders`}
    >
      <div className="form">
        <p style={{ margin: 0 }}>
          {n.toLocaleString()} {n === 1 ? 'photo or video' : 'photos and videos'} in{' '}
          {folders.length} {folders.length === 1 ? 'folder' : 'folders'}
          {skipped > 0 &&
            ` (${skipped.toLocaleString()} other ${skipped === 1 ? 'file' : 'files'} left out)`}
          . Pictures already in your library are skipped.
        </p>
        <label className="check-row">
          <input type="checkbox" checked={albums} onChange={(e) => setAlbums(e.target.checked)} />{' '}
          Make an album for each folder
        </label>
        {albums && (
          <p className="meta" style={{ margin: 0 }}>
            {folders
              .slice(0, 6)
              .map((f) => `“${f}”`)
              .join(', ')}
            {folders.length > 6 && ` and ${folders.length - 6} more`}. Albums that already have the
            name are added to.
          </p>
        )}
        <div className="actions">
          <button type="button" className="button" onClick={() => onImport(albums)}>
            <Upload size={16} /> Upload
          </button>
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Dialog>
  );
}
