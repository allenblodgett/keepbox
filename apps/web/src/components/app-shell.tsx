'use client';

import type { User } from '@keepbox/contracts';
import { LogoMark } from './logo';
import {
  Activity,
  Puzzle,
  RefreshCw,
  Webhook,
  Bot,
  KeyRound,
  Bell,
  Circle,
  FileText,
  FolderClosed,
  HardDrive,
  Images,
  LayoutGrid,
  LogOut,
  Mail,
  Menu,
  Plus,
  ScanFace,
  ScrollText,
  Share2,
  ShieldCheck,
  Trash2,
  UserCog,
  Users,
  UsersRound,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState, type ReactNode } from 'react';
import type { Space } from '../app/(app)/files/types';
import { formatSize } from '../app/(app)/files/format';
import { api } from '../lib/api';
import { DropdownMenuButton, ToastProvider } from './ui';
import { RealtimeProvider, useLiveState } from '../lib/realtime';
import { CurrentUserContext } from '../lib/current-user';
import { NotificationBell } from './notifications';
import { SHOWN_LABEL, StatusDialog, StatusDot } from './presence';
import { useMyStatus } from '../lib/status';
import { NameDialog } from '../app/(app)/files/dialogs';

const ADMIN_LINKS = [
  { href: '/admin/people', label: 'People', Icon: UserCog },
  { href: '/admin/groups', label: 'Groups', Icon: UsersRound },
  { href: '/admin/spaces', label: 'Team spaces', Icon: LayoutGrid },
  { href: '/admin/sharing', label: 'Sharing', Icon: Share2 },
  { href: '/admin/storage', label: 'Storage', Icon: HardDrive },
  { href: '/admin/office', label: 'Office', Icon: FileText },
  { href: '/admin/photos', label: 'Photos', Icon: ScanFace },
  { href: '/admin/email', label: 'Email', Icon: Mail },
  { href: '/admin/sign-in', label: 'Sign-in', Icon: KeyRound },
  { href: '/admin/automation', label: 'Automation', Icon: Bot },
  { href: '/admin/extensions', label: 'Extensions', Icon: Puzzle },
  { href: '/admin/activity', label: 'Audit log', Icon: ScrollText },
  { href: '/admin/updates', label: 'Updates', Icon: RefreshCw },
] as const;

const initials = (name: string) =>
  name
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');

export function AppShell({
  user,
  spaces,
  children,
}: {
  user: User;
  spaces: Space[];
  children: ReactNode;
}) {
  const [navOpen, setNavOpen] = useState(false);
  const onPhotos = usePathname().startsWith('/photos');
  return (
    <CurrentUserContext.Provider value={user}>
      <ToastProvider>
        <RealtimeProvider>
          <div className="shell" data-nav-open={navOpen}>
            <Suspense fallback={<aside className="sidebar" />}>
              <Sidebar user={user} spaces={spaces} onNavigate={() => setNavOpen(false)} />
            </Suspense>
            <div className="main" id="main">
              <div className="mobile-bar">
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Open navigation"
                  onClick={() => setNavOpen(true)}
                >
                  <Menu size={20} />
                </button>
                <span className="brand" style={{ margin: 0 }}>
                  <LogoMark size={18} app={onPhotos ? 'photos' : 'files'} /> Keepbox
                </span>
              </div>
              {children}
            </div>
            <LiveStatus />
          </div>
        </RealtimeProvider>
      </ToastProvider>
    </CurrentUserContext.Provider>
  );
}

/** A quiet hint while live updates are unavailable; pages still work, they just don't update by themselves. */
function LiveStatus() {
  const state = useLiveState();
  if (state !== 'offline') return null;
  return (
    <div className="live-status" role="status">
      <span className="live-dot" aria-hidden /> Reconnecting… changes by others will appear when
      you&rsquo;re back online.
    </div>
  );
}

function Sidebar({
  user,
  spaces,
  onNavigate,
}: {
  user: User;
  spaces: Space[];
  onNavigate: () => void;
}) {
  const pathname = usePathname();
  const params = useSearchParams();
  const router = useRouter();
  const personal = spaces.find((s) => s.kind === 'personal');
  const teams = spaces.filter((s) => s.kind === 'team');
  const [usage, setUsage] = useState<{ used: number; quota: number | null } | null>(null);
  const [creating, setCreating] = useState(false);
  const status = useMyStatus();
  const [statusOpen, setStatusOpen] = useState(false);

  useEffect(() => {
    if (!personal) return;
    api<{ used: number; reserved: number; quota: number | null }>(`/spaces/${personal.id}/usage`)
      .then((u) => setUsage({ used: u.used, quota: u.quota }))
      .catch(() => {});
  }, [personal, params]);

  const onFiles = pathname === '/files';
  const view = params.get('view');
  const space = params.get('space') ?? personal?.id;
  const current = (match: boolean) => (match ? { 'aria-current': 'page' as const } : {});

  return (
    <aside className="sidebar" aria-label="Main navigation">
      <div className="brand-row">
        <Link href="/files" className="brand" onClick={onNavigate}>
          <LogoMark size={20} app={pathname.startsWith('/photos') ? 'photos' : 'files'} /> Keepbox
        </Link>
        <NotificationBell onNavigate={onNavigate} />
      </div>

      <nav style={{ display: 'grid', gap: 2 }}>
        <Link
          href={`/files${personal ? `?space=${personal.id}` : ''}`}
          className="nav-link"
          onClick={onNavigate}
          {...current(onFiles && !view && space === personal?.id)}
        >
          <FolderClosed size={18} /> <span className="label">My files</span>
        </Link>
        <Link
          href="/photos"
          className="nav-link"
          onClick={onNavigate}
          {...current(pathname.startsWith('/photos'))}
        >
          <Images size={18} /> <span className="label">Photos</span>
        </Link>
        <Link
          href="/files?view=shared"
          className="nav-link"
          onClick={onNavigate}
          {...current(onFiles && view === 'shared')}
        >
          <Users size={18} /> <span className="label">Shared with me</span>
        </Link>
        <Link
          href="/files?view=recent"
          className="nav-link"
          onClick={onNavigate}
          {...current(onFiles && view === 'recent')}
        >
          <FileText size={18} /> <span className="label">Recent documents</span>
        </Link>
        <Link
          href="/activity"
          className="nav-link"
          onClick={onNavigate}
          {...current(pathname === '/activity')}
        >
          <Activity size={18} /> <span className="label">Activity</span>
        </Link>
        <Link
          href={`/files?view=trash${personal ? `&space=${personal.id}` : ''}`}
          className="nav-link"
          onClick={onNavigate}
          {...current(onFiles && view === 'trash')}
        >
          <Trash2 size={18} /> <span className="label">Trash</span>
        </Link>

        <div className="nav-section with-action">
          Team spaces
          <button
            type="button"
            className="icon-btn small"
            aria-label="New team space"
            title="New team space"
            onClick={() => setCreating(true)}
          >
            <Plus size={15} />
          </button>
        </div>
        {teams.map((t) => (
          <Link
            key={t.id}
            // A space with a home page opens on it (CLOUD-65).
            href={t.homePageId ? `/pages?page=${t.homePageId}` : `/files?space=${t.id}`}
            className="nav-link"
            onClick={onNavigate}
            {...current(onFiles && !view && space === t.id)}
          >
            <UsersRound size={18} /> <span className="label">{t.name}</span>
          </Link>
        ))}

        {user.isAdmin && (
          <>
            <div className="nav-section">Administration</div>
            {ADMIN_LINKS.map(({ href, label, Icon }) => (
              <Link
                key={href}
                href={href}
                className="nav-link"
                onClick={onNavigate}
                {...current(pathname.startsWith(href))}
              >
                <Icon size={18} /> <span className="label">{label}</span>
              </Link>
            ))}
          </>
        )}
      </nav>

      <NameDialog
        open={creating}
        title="New team space"
        initial=""
        submitLabel="Create"
        onClose={() => setCreating(false)}
        onSubmit={async (name) => {
          const { id } = await api<{ id: string }>('/spaces', { body: { name } });
          setCreating(false);
          onNavigate();
          router.push(`/files?space=${id}`);
          router.refresh();
        }}
      />

      <div className="sidebar-footer">
        {usage && (
          <div className="usage" aria-label="Storage used">
            {usage.quota !== null && (
              <div className="usage-bar">
                <span
                  style={{
                    width: `${Math.min(100, (usage.used / usage.quota) * 100).toFixed(1)}%`,
                  }}
                />
              </div>
            )}
            {formatSize(usage.used)} used
            {usage.quota !== null ? ` of ${formatSize(usage.quota)}` : ''}
          </div>
        )}
        <DropdownMenuButton
          align="start"
          trigger={
            <button type="button" className="user-button" aria-label="Account menu">
              <span className="avatar" aria-hidden="true">
                {initials(user.displayName)}
                {status && <StatusDot shown={status.shown} label={false} />}
              </span>
              <span className="who">
                <span>{user.displayName}</span>
                {status?.message ? (
                  <span className="user-status-message">{status.message}</span>
                ) : (
                  <span>{user.email}</span>
                )}
              </span>
            </button>
          }
          entries={[
            {
              label: status
                ? `Status: ${status.availability === 'invisible' ? 'Invisible' : SHOWN_LABEL[status.shown]}…`
                : 'Set status…',
              icon: status ? (
                <StatusDot shown={status.shown} label={false} />
              ) : (
                <Circle size={16} />
              ),
              onSelect: () => setStatusOpen(true),
            },
            'separator',
            {
              label: 'Notification settings',
              icon: <Bell size={16} />,
              onSelect: () => {
                onNavigate();
                router.push('/account/notifications');
              },
            },
            {
              label: 'Webhooks',
              icon: <Webhook size={16} />,
              onSelect: () => {
                onNavigate();
                router.push('/account/webhooks');
              },
            },
            {
              label: 'Security settings',
              icon: <ShieldCheck size={16} />,
              onSelect: () => {
                onNavigate();
                router.push('/account/security');
              },
            },
            'separator',
            {
              label: 'Sign out',
              icon: <LogOut size={16} />,
              onSelect: () =>
                void api<{ redirect?: string } | undefined>('/auth/logout', { method: 'POST' })
                  .then((r) => {
                    // Signed in through a provider: sign out there too (CLOUD-15).
                    if (r?.redirect) window.location.href = r.redirect;
                    else {
                      router.replace('/sign-in');
                      router.refresh();
                    }
                  })
                  .catch(() => router.replace('/sign-in')),
            },
          ]}
        />
      </div>
      {statusOpen && <StatusDialog status={status} onClose={() => setStatusOpen(false)} />}
    </aside>
  );
}
