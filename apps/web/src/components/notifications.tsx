'use client';

import {
  AlertTriangle,
  AtSign,
  Bell,
  HardDrive,
  MessageSquare,
  Settings,
  Share2,
  Upload,
  X,
} from 'lucide-react';
import { Popover } from 'radix-ui';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { useCurrentUser } from '../lib/current-user';
import { useLive } from '../lib/realtime';
import { useMyStatus } from '../lib/status';
import { relativeTime } from './comments';
import { useToast } from './ui';

/** The notification bell (CLOUD-48): unread count, the list, and live arrivals. */

interface Item {
  id: string;
  type: string;
  text: string;
  excerpt: string | null;
  link: string;
  actor: { id: string; name: string } | null;
  count: number;
  createdAt: string;
  updatedAt: string;
  read: boolean;
}
interface Page {
  items: Item[];
  unread: number;
  nextCursor: string | null;
}

const ICONS: Record<string, ReactNode> = {
  'comment.mention': <AtSign size={16} />,
  'comment.reply': <MessageSquare size={16} />,
  'share.received': <Share2 size={16} />,
  'link.upload': <Upload size={16} />,
  'quota.warning': <HardDrive size={16} />,
  'admin.alert': <AlertTriangle size={16} />,
};

export function NotificationBell({ onNavigate }: { onNavigate?: () => void }) {
  const me = useCurrentUser();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<Page | null>(null);
  const [more, setMore] = useState<Item[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  /** Unread IDs already shown, so only genuinely new arrivals pop up. */
  const known = useRef<Set<string> | null>(null);
  // Do not disturb mutes pop-ups; notifications still collect in the bell (CLOUD-50).
  const status = useMyStatus();
  const dnd = useRef(false);
  dnd.current = status?.availability === 'dnd';

  const load = useCallback(async () => {
    try {
      const p = await api<Page>('/notifications?limit=30');
      setPage(p);
      setCursor(p.nextCursor);
      setMore([]);
      const unread = p.items.filter((i) => !i.read);
      if (known.current) {
        const fresh = unread.filter((i) => !known.current!.has(i.id));
        // One quiet toast for something new, unless the list is open anyway.
        const first = fresh[0];
        if (first && !open && !dnd.current && document.visibilityState === 'visible') {
          toast.show(first.text, {
            action: { label: 'View', run: () => void openItem(first) },
          });
        }
      }
      known.current = new Set(unread.map((i) => `${i.id}`));
    } catch {
      // The bell stays as it was; the next change or reconnect tries again.
    }
  }, [open, toast]);

  useEffect(() => {
    void load();
  }, [load]);
  useLive(me ? [`notifications:${me.id}`] : null, () => void load(), 500);

  // An email's "Open" link to /files?notifications=1 opens the list.
  useEffect(() => {
    if (params.get('notifications') === '1') setOpen(true);
  }, [params]);

  // The tab title shows the unread count, as mail apps do.
  const unread = page?.unread ?? 0;
  useEffect(() => {
    const base = document.title.replace(/^\(\d+\+?\) /, '');
    document.title = unread ? `(${unread > 99 ? '99+' : unread}) ${base}` : base;
  }, [unread, pathname]);

  async function openItem(item: Item) {
    setOpen(false);
    onNavigate?.();
    if (!item.read) {
      await api('/notifications/read', { body: { ids: [item.id] } }).catch(() => {});
    }
    router.push(item.link);
  }

  const markAll = async () => {
    await api('/notifications/read', { body: {} }).catch(() => {});
    await load();
  };

  const dismiss = async (item: Item) => {
    setMore((m) => m.filter((x) => x.id !== item.id));
    setPage((p) =>
      p
        ? {
            ...p,
            items: p.items.filter((x) => x.id !== item.id),
            unread: p.unread - (item.read ? 0 : 1),
          }
        : p,
    );
    await api(`/notifications/${item.id}`, { method: 'DELETE' }).catch(() => {});
  };

  const loadMore = async () => {
    if (!cursor) return;
    const p = await api<Page>(`/notifications?limit=30&before=${encodeURIComponent(cursor)}`);
    setMore((m) => [...m, ...p.items]);
    setCursor(p.nextCursor);
  };

  const items = [...(page?.items ?? []), ...more];

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="icon-btn bell"
          aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'}
        >
          <Bell size={18} />
          {unread > 0 && (
            <span className="bell-count" aria-hidden>
              {unread > 99 ? '99+' : unread}
            </span>
          )}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="notifications"
          side="right"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          aria-label="Notifications"
        >
          <div className="notifications-head">
            <h2>Notifications</h2>
            <span className="grow" />
            {unread > 0 && (
              <button type="button" className="button ghost small" onClick={() => void markAll()}>
                Mark all read
              </button>
            )}
            <Link
              href="/account/notifications"
              className="icon-btn small"
              aria-label="Notification settings"
              onClick={() => {
                setOpen(false);
                onNavigate?.();
              }}
            >
              <Settings size={16} />
            </Link>
          </div>
          {page === null ? (
            <p className="notifications-empty">Loading…</p>
          ) : items.length === 0 ? (
            <div className="notifications-empty">
              <Bell size={28} strokeWidth={1.4} aria-hidden />
              <p>You’re all caught up.</p>
            </div>
          ) : (
            <ul className="notification-list">
              {items.map((item) => (
                <li key={item.id} className={item.read ? 'notification' : 'notification unread'}>
                  <button
                    type="button"
                    className="notification-open"
                    onClick={() => void openItem(item)}
                  >
                    <span className="notification-icon" aria-hidden>
                      {ICONS[item.type] ?? <Bell size={16} />}
                    </span>
                    <span className="notification-main">
                      <span className="notification-text">{item.text}</span>
                      {item.excerpt && <span className="notification-excerpt">{item.excerpt}</span>}
                      <time
                        dateTime={item.updatedAt}
                        title={new Date(item.updatedAt).toLocaleString()}
                      >
                        {relativeTime(item.updatedAt)}
                      </time>
                    </span>
                    {!item.read && <span className="unread-dot" aria-label="Unread" />}
                  </button>
                  <button
                    type="button"
                    className="icon-btn small notification-dismiss"
                    aria-label="Dismiss"
                    onClick={() => void dismiss(item)}
                  >
                    <X size={14} />
                  </button>
                </li>
              ))}
              {cursor && (
                <li className="notifications-more">
                  <button
                    type="button"
                    className="button ghost small"
                    onClick={() => void loadMore()}
                  >
                    Show older
                  </button>
                </li>
              )}
            </ul>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
