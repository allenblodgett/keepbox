'use client';

import {
  Activity as ActivityIcon,
  FilePen,
  FilePlus,
  FolderInput,
  Link2,
  MessageSquare,
  Pencil,
  RotateCcw,
  Share2,
  Trash2,
  UserMinus,
  XCircle,
} from 'lucide-react';
import Link from 'next/link';
import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { useLive } from '../lib/realtime';
import { relativeTime } from './comments';

/** The activity feed (CLOUD-49): the whole stream, or one file or folder's history. */

export interface ActivityItem {
  id: string;
  at: string;
  action:
    | 'created'
    | 'updated'
    | 'renamed'
    | 'moved'
    | 'trashed'
    | 'restored'
    | 'deleted'
    | 'shared'
    | 'unshared'
    | 'link_created'
    | 'commented';
  actor: { kind: 'user'; id: string; name: string; you: boolean } | { kind: 'link' | 'system' };
  item: { id: string; kind: 'folder' | 'file' | 'page'; name: string; available: boolean };
  parent: { id: string; name: string } | null;
  data: Record<string, unknown>;
  count: number;
}

const ICONS: Record<ActivityItem['action'], ReactNode> = {
  created: <FilePlus size={16} />,
  updated: <FilePen size={16} />,
  renamed: <Pencil size={16} />,
  moved: <FolderInput size={16} />,
  trashed: <Trash2 size={16} />,
  restored: <RotateCcw size={16} />,
  deleted: <XCircle size={16} />,
  shared: <Share2 size={16} />,
  unshared: <UserMinus size={16} />,
  link_created: <Link2 size={16} />,
  commented: <MessageSquare size={16} />,
};

const ROLE: Record<string, string> = {
  viewer: 'can view',
  commenter: 'can comment',
  editor: 'can edit',
  owner: 'owner',
};

const str = (v: unknown) => (typeof v === 'string' ? v : '');

function actorName(a: ActivityItem['actor']) {
  if (a.kind === 'user') return a.you ? 'You' : a.name;
  return a.kind === 'link' ? 'Someone with a public link' : 'Automatic cleanup';
}

/** One readable sentence, with the item (and folders) as links where they can be opened. */
export function describeActivity(e: ActivityItem, options: { showParent: boolean }): ReactNode {
  const who = <strong>{actorName(e.actor)}</strong>;
  // Pages (CLOUD-65) open in Pages; their parent is a page too.
  const isPage = e.item.kind === 'page';
  const open = (id: string) => (isPage ? `/pages?page=${id}` : `/files?open=${id}`);
  const item = e.item.available ? (
    <Link href={open(e.item.id)} className="activity-item">
      {e.item.name}
    </Link>
  ) : (
    <span className="activity-item gone">{e.item.name}</span>
  );
  const folder = (id: string | null, name: string) =>
    id ? (
      <Link href={open(id)} className="activity-folder">
        {name}
      </Link>
    ) : (
      <span>the top level</span>
    );
  const where =
    options.showParent && e.parent ? <> in {folder(e.parent.id, e.parent.name)}</> : null;
  const d = e.data;
  const whom = d.you ? 'you' : str(d.principalName) || 'someone';
  switch (e.action) {
    case 'created':
      return (
        <>
          {who} {e.actor.kind === 'link' ? 'uploaded' : 'created'} {item}
          {where}
        </>
      );
    case 'updated':
      return (
        <>
          {who} changed {item}
          {e.count > 1 ? ` (${e.count} saves)` : ''}
          {where}
        </>
      );
    case 'renamed':
      return (
        <>
          {who} renamed {str(d.from)} to {item}
        </>
      );
    case 'moved':
      return (
        <>
          {who} moved {item} from{' '}
          {folder((d.fromParentId as string | null) ?? null, str(d.fromParentName))} to{' '}
          {folder(e.parent?.id ?? null, e.parent?.name ?? '')}
        </>
      );
    case 'trashed':
      return (
        <>
          {who} moved {item} to the trash
        </>
      );
    case 'restored':
      return (
        <>
          {who} restored {item}
        </>
      );
    case 'deleted':
      return (
        <>
          {who} deleted {item} for good
        </>
      );
    case 'shared':
      return (
        <>
          {who} shared {item} with {whom}
          {ROLE[str(d.role)] ? ` (${ROLE[str(d.role)]!})` : ''}
        </>
      );
    case 'unshared':
      return (
        <>
          {who} stopped sharing {item} with {whom}
        </>
      );
    case 'link_created':
      return (
        <>
          {who} created{' '}
          {d.scope === 'upload'
            ? 'a file-drop link'
            : d.scope === 'edit'
              ? 'an editable public link'
              : 'a public link'}{' '}
          to {item}
        </>
      );
    case 'commented':
      return (
        <>
          {who} commented on {item}
        </>
      );
  }
}

const dayLabel = (iso: string) => {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    ...(d.getFullYear() !== today.getFullYear() && { year: 'numeric' }),
  });
};

/**
 * A list of events, newest first, grouped by day. `nodeId` limits it to one
 * file or folder (and everything inside); `topics` keep it live.
 */
export function ActivityList({
  nodeId,
  who = 'all',
  kind = 'all',
  topics,
  compact = false,
}: {
  nodeId?: string;
  who?: 'all' | 'me' | 'others';
  kind?: 'all' | 'changes' | 'sharing' | 'comments';
  topics: string[];
  compact?: boolean;
}) {
  const [items, setItems] = useState<ActivityItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const base = `/activity${nodeId ? `/files/${nodeId}` : ''}?who=${who}&kind=${kind}&limit=${compact ? 30 : 50}${nodeId ? '' : '&pages=true'}`;

  const load = useCallback(async () => {
    try {
      const page = await api<{ items: ActivityItem[]; nextCursor: string | null }>(base);
      setItems(page.items);
      setCursor(page.nextCursor);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [base]);

  useEffect(() => {
    setItems(null);
    void load();
  }, [load]);
  useLive(topics, () => void load(), 1_500);

  const more = async () => {
    if (!cursor) return;
    const page = await api<{ items: ActivityItem[]; nextCursor: string | null }>(
      `${base}&before=${encodeURIComponent(cursor)}`,
    );
    setItems((prev) => [...(prev ?? []), ...page.items]);
    setCursor(page.nextCursor);
  };

  if (error) return <p className="activity-empty">{error}</p>;
  if (!items) return <p className="activity-empty">Loading activity…</p>;
  if (items.length === 0)
    return (
      <div className="activity-empty">
        <ActivityIcon size={28} strokeWidth={1.4} aria-hidden />
        <p>Nothing has happened here yet.</p>
      </div>
    );

  let lastDay = '';
  return (
    <div className={compact ? 'activity compact' : 'activity'}>
      <ol className="feed-list" aria-label="Activity">
        {items.map((e) => {
          const day = dayLabel(e.at);
          const heading = day !== lastDay;
          lastDay = day;
          return (
            <Fragment key={e.id}>
              {heading && (
                <li className="activity-day" aria-hidden={compact}>
                  {day}
                </li>
              )}
              <li className="activity-event">
                <span className={`activity-icon ${e.action}`} aria-hidden>
                  {ICONS[e.action]}
                </span>
                <div className="activity-main">
                  <p className="activity-text">{describeActivity(e, { showParent: !nodeId })}</p>
                  {typeof e.data.excerpt === 'string' && e.data.excerpt && (
                    <p className="activity-excerpt">“{e.data.excerpt}”</p>
                  )}
                  <time dateTime={e.at} title={new Date(e.at).toLocaleString()}>
                    {relativeTime(e.at)}
                  </time>
                </div>
              </li>
            </Fragment>
          );
        })}
      </ol>
      {cursor && (
        <button
          type="button"
          className="button ghost small activity-more"
          onClick={() => void more()}
        >
          Show older
        </button>
      )}
    </div>
  );
}
