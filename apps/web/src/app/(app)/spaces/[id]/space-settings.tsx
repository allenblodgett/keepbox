'use client';

import { StatusDot } from '../../../../components/presence';
import { useStatuses } from '../../../../lib/status';
import { ArrowLeft, LogOut, Trash2, UserRound, UsersRound } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { PrincipalPicker, type Principal } from '../../../../components/principal-picker';
import { Dialog, useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { LimitsForm } from '../../admin/limits-form';

type Role = 'viewer' | 'commenter' | 'editor' | 'owner';

interface Member {
  principalType: 'user' | 'group';
  principalId: string;
  name: string;
  detail: string | null;
  role: Role;
}

interface SpaceDetail {
  id: string;
  kind: 'personal' | 'team';
  name: string;
  role: Role | null;
  canManage: boolean;
  members: Member[];
  quotaBytes: number | null;
  storagePool: string | null;
  sharing: Record<'links' | 'shares', SharingSwitch>;
}

interface SharingSwitch {
  installation: boolean;
  space: boolean;
  allowed: boolean;
}

const SHARING_OPTIONS = [
  {
    kind: 'shares',
    label: 'Share with people and groups',
    help: 'Editors can share files and folders with people and groups who aren’t members.',
    on: 'Sharing with people is on',
    off: 'Sharing with people is off. Existing shares are paused.',
  },
  {
    kind: 'links',
    label: 'Public links',
    help: 'Editors can make links that work for anyone, without an account.',
    on: 'Public links are on',
    off: 'Public links are off. Existing links are paused.',
  },
] as const;

export const ROLE_OPTIONS: { value: Role; label: string; help: string }[] = [
  { value: 'viewer', label: 'Can view', help: 'See and download' },
  { value: 'commenter', label: 'Can comment', help: 'View and comment' },
  { value: 'editor', label: 'Can edit', help: 'Add, change, move and trash files' },
  { value: 'owner', label: 'Owner', help: 'Everything, including members and deleting the space' },
];

/** Team-space settings (CLOUD-42): name, members and roles, limits, leave and delete. */
export function SpaceSettings({ spaceId }: { spaceId: string }) {
  const router = useRouter();
  const toast = useToast();
  const [space, setSpace] = useState<SpaceDetail | null>(null);
  const [me, setMe] = useState<{ id: string; isAdmin: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<Principal | null>(null);
  const [role, setRole] = useState<Role>('editor');
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    try {
      const s = await api<SpaceDetail>(`/spaces/${spaceId}`);
      setSpace(s);
      setName(s.name);
    } catch {
      setMissing(true);
    }
  }, [spaceId]);

  useEffect(() => {
    void load();
    api<{ user: { id: string; isAdmin: boolean } }>('/auth/session')
      .then((r) => setMe(r.user))
      .catch(() => {});
  }, [load]);

  const exclude = useMemo(() => new Set(space?.members.map((m) => m.principalId)), [space]);
  // Who's around (CLOUD-50).
  const statuses = useStatuses(
    space?.members.filter((m) => m.principalType === 'user').map((m) => m.principalId) ?? [],
  );

  const run = (p: Promise<unknown>, message: string) =>
    p
      .then(() => {
        setError(null);
        toast.show(message);
        router.refresh();
        return load();
      })
      .catch((err: Error) => setError(err.message));

  if (missing) {
    return (
      <main className="explorer admin-page">
        <div className="empty-state">
          <h2>Space not found</h2>
          <p className="meta">It may have been deleted, or you’re no longer a member.</p>
          <Link href="/files" className="button secondary">
            Back to My files
          </Link>
        </div>
      </main>
    );
  }
  if (!space) return <p className="empty-state">Loading…</p>;

  const manage = space.canManage;
  const amMember = space.members.some(
    (m) => m.principalType === 'user' && m.principalId === me?.id,
  );

  function rename(e: FormEvent) {
    e.preventDefault();
    if (name.trim() && name.trim() !== space!.name)
      void run(
        api(`/spaces/${spaceId}`, { method: 'PATCH', body: { name: name.trim() } }),
        'Renamed',
      );
  }

  function add(e: FormEvent) {
    e.preventDefault();
    if (!picked) return;
    const who = picked;
    setPicked(null);
    void run(
      api(`/spaces/${spaceId}/members`, {
        method: 'PUT',
        body: { principalType: who.type, principalId: who.id, role },
      }),
      `Added ${who.name}`,
    );
  }

  return (
    <main className="explorer admin-page settings-page">
      <div className="explorer-header">
        <Link href={`/files?space=${space.id}`} className="button ghost back-link">
          <ArrowLeft size={16} /> {space.name}
        </Link>
        <h1 className="page-title">Space settings</h1>
      </div>
      <ErrorAlert message={error} />

      {manage && (
        <section className="settings-section" aria-labelledby="name-heading">
          <h2 id="name-heading" className="section-title">
            Name
          </h2>
          <form className="inline-form" onSubmit={rename}>
            <label htmlFor="space-name" className="sr-only">
              Space name
            </label>
            <input
              id="space-name"
              type="text"
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <button
              type="submit"
              className="button secondary"
              disabled={!name.trim() || name.trim() === space.name}
            >
              Rename
            </button>
          </form>
        </section>
      )}

      <section className="settings-section" aria-labelledby="members-heading">
        <h2 id="members-heading" className="section-title">
          Members
        </h2>
        {manage && (
          <form className="share-add" onSubmit={add}>
            <PrincipalPicker
              kinds={['user', 'group']}
              exclude={exclude}
              picked={picked}
              onPick={setPicked}
              label="Add people or groups"
              placeholder="Add people or groups"
            />
            <label htmlFor="new-role" className="sr-only">
              Role
            </label>
            <select
              id="new-role"
              className="select"
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
            >
              {ROLE_OPTIONS.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </select>
            <button type="submit" className="button" disabled={!picked}>
              Add
            </button>
          </form>
        )}
        <ul className="share-list member-list">
          {space.members.map((m) => (
            <li key={m.principalId}>
              <span className="avatar small" aria-hidden="true">
                {m.principalType === 'group' ? <UsersRound size={14} /> : <UserRound size={14} />}
                {statuses.get(m.principalId) && (
                  <StatusDot shown={statuses.get(m.principalId)!.shown} label={false} />
                )}
              </span>
              <span className="grow">
                {m.name}
                {m.principalId === me?.id && <span className="meta"> (you)</span>}
                {statuses.get(m.principalId)?.message && (
                  <span className="meta"> · {statuses.get(m.principalId)!.message}</span>
                )}
                <small>
                  {m.principalType === 'group'
                    ? `Group${m.detail ? ` · ${m.detail}` : ''}`
                    : m.detail}
                </small>
              </span>
              {manage ? (
                <>
                  <label htmlFor={`role-${m.principalId}`} className="sr-only">
                    Role for {m.name}
                  </label>
                  <select
                    id={`role-${m.principalId}`}
                    className="select"
                    value={m.role}
                    onChange={(e) =>
                      void run(
                        api(`/spaces/${spaceId}/members`, {
                          method: 'PUT',
                          body: {
                            principalType: m.principalType,
                            principalId: m.principalId,
                            role: e.target.value,
                          },
                        }),
                        `${m.name} is now “${ROLE_OPTIONS.find((r) => r.value === e.target.value)?.label}”`,
                      )
                    }
                  >
                    {ROLE_OPTIONS.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                  {m.principalId !== me?.id && (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Remove ${m.name}`}
                      onClick={() =>
                        void run(
                          api(`/spaces/${spaceId}/members/${m.principalId}`, { method: 'DELETE' }),
                          `Removed ${m.name}`,
                        )
                      }
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </>
              ) : (
                <span className="meta">{ROLE_OPTIONS.find((r) => r.value === m.role)?.label}</span>
              )}
            </li>
          ))}
        </ul>
        <p className="meta">
          {ROLE_OPTIONS.map((r) => (
            <span key={r.value} className="role-help">
              <strong>{r.label}:</strong> {r.help}.{' '}
            </span>
          ))}
        </p>
      </section>

      <section className="settings-section" aria-labelledby="sharing-heading">
        <h2 id="sharing-heading" className="section-title">
          Sharing
        </h2>
        <p className="meta">
          Members always see everything in the space. These control sharing outside it. Turning one
          off pauses what’s already shared, and turning it back on restores it.
        </p>
        {SHARING_OPTIONS.map((o) => {
          const sw = space.sharing[o.kind];
          return (
            <label key={o.kind} className="checkbox-option">
              <input
                type="checkbox"
                checked={sw.allowed}
                disabled={!manage || !sw.installation}
                onChange={(e) => {
                  const on = e.target.checked;
                  // Show the change at once; reloading afterwards puts it right if it failed.
                  setSpace({
                    ...space,
                    sharing: { ...space.sharing, [o.kind]: { ...sw, space: on, allowed: on } },
                  });
                  void run(
                    api(`/spaces/${spaceId}/sharing`, {
                      method: 'PATCH',
                      body: { [o.kind]: on },
                    }),
                    on ? o.on : o.off,
                  ).then(load);
                }}
              />
              <span>
                <strong>{o.label}</strong>
                <small>
                  {sw.installation ? o.help : 'Turned off for all team spaces by an administrator.'}
                </small>
              </span>
            </label>
          );
        })}
      </section>

      {me?.isAdmin && (
        <section className="settings-section" aria-labelledby="limits-heading">
          <h2 id="limits-heading" className="section-title">
            Limits <span className="badge">Administrators</span>
          </h2>
          <LimitsForm
            quotaBytes={space.quotaBytes}
            storagePool={space.storagePool}
            onSave={(body) =>
              run(api(`/admin/spaces/${spaceId}`, { method: 'PATCH', body }), 'Limits saved')
            }
          />
        </section>
      )}

      <section className="settings-section danger-zone" aria-labelledby="danger-heading">
        <h2 id="danger-heading" className="section-title">
          Leave or delete
        </h2>
        <div className="danger-actions">
          {amMember && (
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                void api(`/spaces/${spaceId}/members/${me!.id}`, { method: 'DELETE' })
                  .then(() => {
                    toast.show(`You left “${space.name}”`);
                    router.push('/files');
                    router.refresh();
                  })
                  .catch((err: Error) => setError(err.message))
              }
            >
              <LogOut size={16} /> Leave space
            </button>
          )}
          {manage && (
            <button type="button" className="button danger" onClick={() => setDeleting(true)}>
              <Trash2 size={16} /> Delete space…
            </button>
          )}
        </div>
      </section>

      {deleting && (
        <DeleteSpaceDialog
          name={space.name}
          onClose={() => setDeleting(false)}
          onConfirm={() =>
            api(`/spaces/${spaceId}`, { method: 'DELETE' }).then(() => {
              toast.show(`Deleted “${space.name}”`);
              router.push(me?.isAdmin ? '/admin/spaces' : '/files');
              router.refresh();
            })
          }
        />
      )}
    </main>
  );
}

/** Deleting a whole space is irreversible: the name must be typed to confirm. */
function DeleteSpaceDialog({
  name,
  onClose,
  onConfirm,
}: {
  name: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={`Delete “${name}”?`}>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          onConfirm()
            .catch((err: Error) => setError(err.message))
            .finally(() => setBusy(false));
        }}
      >
        <ErrorAlert message={error} />
        <p style={{ margin: 0 }}>
          Every file and folder in this space, its version history, its shares and its public links
          are deleted for everyone. This can’t be undone.
        </p>
        <div className="field">
          <label htmlFor="confirm-name">Type the space’s name to confirm</label>
          <input
            id="confirm-name"
            type="text"
            autoComplete="off"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
        </div>
        <div className="actions">
          <button type="submit" className="button danger solid" disabled={typed !== name || busy}>
            Delete space
          </button>
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}
