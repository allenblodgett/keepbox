'use client';

import { Check, CopyX, ScanSearch, Trash2 } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { idParam } from '../../../../lib/ids';
import { ConfirmDialog } from '../../files/dialogs';
import { formatSize } from '../../files/format';
import { MediaViewer } from '../media-viewer';
import { aspect, thumbSrc, type MediaAsset } from '../types';

type Item = MediaAsset & { sizeBytes: number };
interface Duplicates {
  canEdit: boolean;
  pending: number;
  groups: Item[][];
}
interface Space {
  id: string;
  name: string;
  kind: string;
}

const dims = (a: Item) => (a.width && a.height ? `${a.width} × ${a.height}` : null);

/**
 * Near-duplicates (CLOUD-26): the same picture kept more than once (copies,
 * resized or re-saved versions). Each group suggests keeping the best one;
 * the rest go to the trash (recoverable), or the group is marked "not
 * duplicates" and never suggested again.
 */
export function DuplicatesView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const toast = useToast();
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [data, setData] = useState<Duplicates | null>(null);
  /** Per group (by its best item's id): the items to keep. */
  const [keep, setKeep] = useState<Record<string, Set<string>>>({});
  const [viewing, setViewing] = useState<{ items: Item[]; index: number } | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Space[]>('/spaces').then(setSpaces, (err: Error) => setError(err.message));
  }, []);
  const spaceId =
    idParam(params.get('space')) ?? spaces.find((s) => s.kind === 'personal')?.id ?? null;

  const load = useCallback(async () => {
    if (!spaceId) return;
    try {
      const d = await api<Duplicates>(`/media/duplicates?spaceId=${spaceId}`);
      setData(d);
      setKeep(Object.fromEntries(d.groups.map((g) => [g[0]!.id, new Set([g[0]!.id])])));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [spaceId]);
  useEffect(() => {
    void load();
  }, [load]);

  const trashOthers = async (groups: Item[][]) => {
    const ids = groups.flatMap((g) => {
      const kept = keep[g[0]!.id] ?? new Set([g[0]!.id]);
      return g.filter((a) => !kept.has(a.id)).map((a) => a.id);
    });
    if (!ids.length) return;
    try {
      await api('/media/assets/trash', { body: { ids } });
      toast.show(`Moved ${ids.length} ${ids.length === 1 ? 'copy' : 'copies'} to the trash`);
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const notDuplicates = async (g: Item[]) => {
    try {
      await api('/media/duplicates/not', { body: { ids: g.map((a) => a.id) } });
      toast.show('Got it: they won’t be suggested again');
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const scan = async () => {
    if (!spaceId) return;
    await api('/media/duplicates/scan', { body: { spaceId } });
    toast.show('Checking older items in the background. Come back in a little while.');
  };
  const setParam = (value: string) => {
    const next = new URLSearchParams(params);
    next.set('space', value);
    router.replace(`${pathname}?${next.toString()}`);
  };
  const copies = data?.groups.reduce((n, g) => n + g.length - 1, 0) ?? 0;

  return (
    <main className="explorer photos-page">
      <div className="explorer-header">
        <div className="header-row">
          <h1 className="page-title">Duplicates</h1>
          <span className="grow" />
          {data?.canEdit && data.groups.length > 1 && (
            <button type="button" className="button" onClick={() => setConfirmAll(true)}>
              <Check size={16} /> Keep the best of each
            </button>
          )}
          {spaces.length > 1 && (
            <>
              <label htmlFor="dup-space" className="sr-only">
                Library
              </label>
              <select
                id="dup-space"
                className="select"
                value={spaceId ?? ''}
                onChange={(e) => setParam(e.target.value)}
              >
                {spaces.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.kind === 'personal' ? 'My library' : s.name}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>
        {data && data.groups.length > 0 && (
          <p className="meta" style={{ margin: 0 }}>
            {data.groups.length} {data.groups.length === 1 ? 'picture is' : 'pictures are'} kept
            more than once ({copies} extra {copies === 1 ? 'copy' : 'copies'}). The best version of
            each is ticked to keep.
          </p>
        )}
      </div>
      {error && <div className="alert error">{error}</div>}
      {data && data.pending > 0 && data.canEdit && (
        <div className="people-notice">
          <p>
            {data.pending.toLocaleString()} older{' '}
            {data.pending === 1 ? 'item hasn’t' : 'items haven’t'} been checked for duplicates yet.
          </p>
          <div>
            <button type="button" className="button secondary" onClick={() => void scan()}>
              <ScanSearch size={16} /> Check them
            </button>
          </div>
        </div>
      )}

      {data === null ? (
        <p className="meta">Loading…</p>
      ) : data.groups.length === 0 ? (
        <div className="empty-state">
          <CopyX size={56} strokeWidth={1.2} />
          <h2>No duplicates</h2>
          <p>Pictures kept more than once (copies, resized or re-saved versions) show up here.</p>
        </div>
      ) : (
        <ul className="dup-groups" aria-label="Duplicate groups">
          {data.groups.map((g) => {
            const kept = keep[g[0]!.id] ?? new Set([g[0]!.id]);
            const toTrash = g.length - kept.size;
            return (
              <li key={g[0]!.id} className="dup-group">
                <div className="dup-items">
                  {g.map((a, i) => (
                    <figure key={a.id} className="dup-item" data-keep={kept.has(a.id) || undefined}>
                      <button
                        type="button"
                        className="dup-thumb"
                        style={{ aspectRatio: aspect(a) }}
                        aria-label={`Open ${a.originalName ?? 'item'}`}
                        onClick={() => setViewing({ items: g, index: i })}
                      >
                        {thumbSrc(a) && <img src={thumbSrc(a)!} alt="" loading="lazy" />}
                      </button>
                      <figcaption>
                        {i === 0 ? (
                          <span className="chip small">Best quality</span>
                        ) : (
                          // Same height as the badge, so captions line up.
                          <span
                            className="chip small"
                            aria-hidden="true"
                            style={{ visibility: 'hidden' }}
                          >
                            Copy
                          </span>
                        )}
                        <span className="dup-name" title={a.originalName ?? ''}>
                          {a.originalName ?? 'Untitled'}
                        </span>
                        <small>
                          {[dims(a), formatSize(a.sizeBytes)].filter(Boolean).join(' · ')}
                        </small>
                        {data.canEdit && (
                          <label className="check-row">
                            <input
                              type="checkbox"
                              checked={kept.has(a.id)}
                              onChange={(e) =>
                                setKeep((k) => {
                                  const next = new Set(k[g[0]!.id] ?? [g[0]!.id]);
                                  if (e.target.checked) next.add(a.id);
                                  else next.delete(a.id);
                                  return { ...k, [g[0]!.id]: next };
                                })
                              }
                            />{' '}
                            Keep
                          </label>
                        )}
                      </figcaption>
                    </figure>
                  ))}
                </div>
                {data.canEdit && (
                  <div className="dup-actions">
                    <button
                      type="button"
                      className="button"
                      disabled={toTrash === 0 || kept.size === 0}
                      title={kept.size === 0 ? 'Keep at least one' : undefined}
                      onClick={() => void trashOthers([g])}
                    >
                      <Trash2 size={16} /> Move {toTrash} to trash
                    </button>
                    <button
                      type="button"
                      className="button ghost"
                      onClick={() => void notDuplicates(g)}
                    >
                      Not duplicates
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {viewing && (
        <MediaViewer
          items={viewing.items}
          index={viewing.index}
          onIndex={(index) => setViewing({ ...viewing, index })}
          onClose={() => setViewing(null)}
          onChange={() => {}}
          onRemove={() => {
            setViewing(null);
            void load();
          }}
        />
      )}
      <ConfirmDialog
        open={confirmAll}
        title="Keep the best of each?"
        body={`In every group, the pictures not ticked to keep (${copies} in all, unless you changed the ticks) go to the trash. You can restore them from the trash.`}
        confirmLabel="Move copies to trash"
        onClose={() => setConfirmAll(false)}
        onConfirm={() => {
          setConfirmAll(false);
          void trashOthers(data?.groups ?? []);
        }}
      />
    </main>
  );
}
