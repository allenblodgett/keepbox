'use client';

import {
  Link2,
  Ban,
  CircleCheck,
  EllipsisVertical,
  KeyRound,
  Pencil,
  Search,
  ShieldOff,
  Trash2,
  UserPlus,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { OneTimeSecret } from '../../../../components/one-time-secret';
import { Dialog, DropdownMenuButton, useToast, type MenuEntry } from '../../../../components/ui';
import { api, formText } from '../../../../lib/api';
import { ConfirmDialog } from '../../files/dialogs';
import { formatSize } from '../../files/format';
import { LimitsForm } from '../limits-form';

export interface Person {
  id: string;
  email: string;
  displayName: string;
  isAdmin: boolean;
  status: 'active' | 'disabled';
  mfaEnabled: boolean;
  mustChangePassword: boolean;
  locked: boolean;
  lastSignInAt: string | null;
  createdAt: string;
  space: {
    id: string;
    usedBytes: number;
    quotaBytes: number | null;
    storagePool: string | null;
  } | null;
  groups: { id: string; name: string }[];
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');

const ago = (iso: string | null) => {
  if (!iso) return 'Never';
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
  if (days < 1) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 30) return `${days} days ago`;
  return new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });
};

type DialogState =
  | { kind: 'none' }
  | { kind: 'add' }
  | { kind: 'edit'; person: Person }
  | { kind: 'secret'; person: Person; password: string; created: boolean }
  | { kind: 'reset-password'; person: Person }
  | { kind: 'reset-mfa'; person: Person }
  | { kind: 'identities'; person: Person }
  | { kind: 'delete'; person: Person };

/** Admin → People (CLOUD-42). */
export function PeopleAdmin() {
  const toast = useToast();
  const [people, setPeople] = useState<Person[] | null>(null);
  const [me, setMe] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<'' | 'active' | 'disabled'>('');
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>({ kind: 'none' });
  const [mailReady, setMailReady] = useState(false);

  const load = useCallback(async () => {
    const qs = new URLSearchParams();
    if (query.trim()) qs.set('q', query.trim());
    if (status) qs.set('status', status);
    try {
      setPeople(await api<Person[]>(`/admin/users${qs.size ? `?${qs.toString()}` : ''}`));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [query, status]);

  useEffect(() => {
    const t = setTimeout(() => void load(), query ? 250 : 0);
    return () => clearTimeout(t);
  }, [load, query]);

  useEffect(() => {
    api<{ user: { id: string } }>('/auth/session').then(
      (r) => setMe(r.user.id),
      () => {},
    );
    api<{ configured: boolean }>('/admin/mail').then(
      (r) => setMailReady(r.configured),
      () => {},
    );
  }, []);

  const act = (p: Promise<unknown>, message: string) =>
    p
      .then(() => {
        setError(null);
        toast.show(message);
        return load();
      })
      .catch((err: Error) => setError(err.message));

  function menu(p: Person): MenuEntry[] {
    const self = p.id === me;
    return [
      {
        label: 'Edit…',
        icon: <Pencil size={16} />,
        onSelect: () => setDialog({ kind: 'edit', person: p }),
      },
      {
        label: 'Reset password…',
        icon: <KeyRound size={16} />,
        onSelect: () => setDialog({ kind: 'reset-password', person: p }),
      },
      {
        label: 'Connected accounts…',
        icon: <Link2 size={16} />,
        onSelect: () => setDialog({ kind: 'identities', person: p }),
      },
      ...(p.mfaEnabled
        ? [
            {
              label: 'Reset two-step verification…',
              icon: <ShieldOff size={16} />,
              onSelect: () => setDialog({ kind: 'reset-mfa', person: p }),
            },
          ]
        : []),
      ...(self
        ? []
        : [
            p.status === 'active'
              ? {
                  label: 'Disable account',
                  icon: <Ban size={16} />,
                  onSelect: () =>
                    void act(
                      api(`/admin/users/${p.id}`, {
                        method: 'PATCH',
                        body: { status: 'disabled' },
                      }),
                      `${p.displayName} can no longer sign in`,
                    ),
                }
              : {
                  label: 'Enable account',
                  icon: <CircleCheck size={16} />,
                  onSelect: () =>
                    void act(
                      api(`/admin/users/${p.id}`, { method: 'PATCH', body: { status: 'active' } }),
                      `${p.displayName} can sign in again`,
                    ),
                },
            'separator' as const,
            {
              label: 'Delete…',
              icon: <Trash2 size={16} />,
              danger: true,
              onSelect: () => setDialog({ kind: 'delete', person: p }),
            },
          ]),
    ];
  }

  return (
    <main className="explorer admin-page">
      <div className="explorer-header">
        <div className="header-row">
          <h1 className="page-title">People</h1>
          <span className="grow" />
          <button type="button" className="button" onClick={() => setDialog({ kind: 'add' })}>
            <UserPlus size={16} /> Add person
          </button>
        </div>
        <div className="header-row">
          <div className="search small">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              aria-label="Search people"
              placeholder="Search by name or email"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <label htmlFor="status-filter" className="sr-only">
            Status
          </label>
          <select
            id="status-filter"
            className="select"
            value={status}
            onChange={(e) => setStatus(e.target.value as typeof status)}
          >
            <option value="">Everyone</option>
            <option value="active">Active</option>
            <option value="disabled">Disabled</option>
          </select>
          {people && (
            <span className="meta">
              {people.length} {people.length === 1 ? 'person' : 'people'}
            </span>
          )}
        </div>
      </div>
      <ErrorAlert message={error} />

      {people === null ? (
        <p className="meta">Loading…</p>
      ) : (
        <div className="table-wrap">
          <table className="space-table people-table">
            <thead>
              <tr>
                <th scope="col">Person</th>
                <th scope="col">Groups</th>
                <th scope="col">Storage</th>
                <th scope="col">Last sign-in</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {people.map((p) => (
                <tr key={p.id} data-status={p.status}>
                  <td>
                    <button
                      type="button"
                      className="person-cell"
                      onClick={() => setDialog({ kind: 'edit', person: p })}
                    >
                      <span className="avatar" aria-hidden="true">
                        {initials(p.displayName)}
                      </span>
                      <span className="grow">
                        <span className="person-name">
                          {p.displayName}
                          {p.id === me && <span className="meta"> (you)</span>}
                        </span>
                        <small>{p.email}</small>
                        <span className="badges">
                          {p.isAdmin && <span className="badge accent">Admin</span>}
                          {p.status === 'disabled' && (
                            <span className="badge danger">Disabled</span>
                          )}
                          {p.locked && <span className="badge warn">Locked out</span>}
                          {p.mustChangePassword && (
                            <span className="badge warn">Temporary password</span>
                          )}
                          {p.mfaEnabled && <span className="badge ok">Two-step on</span>}
                        </span>
                      </span>
                    </button>
                  </td>
                  <td className="meta">
                    {p.groups.length ? p.groups.map((g) => g.name).join(', ') : '—'}
                  </td>
                  <td className="meta">
                    {p.space ? formatSize(p.space.usedBytes) : '—'}
                    {p.space?.quotaBytes !== null && p.space?.quotaBytes !== undefined && (
                      <> of {formatSize(p.space.quotaBytes)}</>
                    )}
                  </td>
                  <td className="meta">{ago(p.lastSignInAt)}</td>
                  <td>
                    <DropdownMenuButton
                      entries={menu(p)}
                      trigger={
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Actions for ${p.displayName}`}
                        >
                          <EllipsisVertical size={18} />
                        </button>
                      }
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {dialog.kind === 'identities' && (
        <IdentitiesDialog person={dialog.person} onClose={() => setDialog({ kind: 'none' })} />
      )}
      {dialog.kind === 'add' && (
        <AddPersonDialog
          mailReady={mailReady}
          onClose={() => setDialog({ kind: 'none' })}
          onCreated={(person, password) => {
            void load();
            if (password) setDialog({ kind: 'secret', person, password, created: true });
            else {
              setDialog({ kind: 'none' });
              toast.show(`Invitation sent to ${person.email}`);
            }
          }}
          onAdded={(person) => {
            setDialog({ kind: 'none' });
            toast.show(`Added ${person.displayName}`);
            void load();
          }}
        />
      )}
      {dialog.kind === 'edit' && (
        <EditPersonDialog
          person={dialog.person}
          self={dialog.person.id === me}
          onClose={() => setDialog({ kind: 'none' })}
          onSaved={(message) => {
            setDialog({ kind: 'none' });
            void act(Promise.resolve(), message);
          }}
        />
      )}
      {dialog.kind === 'secret' && (
        <Dialog
          open
          onOpenChange={(o) => !o && setDialog({ kind: 'none' })}
          title={dialog.created ? `${dialog.person.displayName} can sign in` : 'Temporary password'}
        >
          <p style={{ marginTop: 0 }}>
            Give {dialog.person.displayName} this temporary password and their email,{' '}
            <strong>{dialog.person.email}</strong>. They’ll choose their own password when they
            first sign in.
          </p>
          <OneTimeSecret
            label="Temporary password"
            value={dialog.password}
            note="Shown once. Keepbox stores only a hash of it."
          />
          <div className="actions">
            <button type="button" className="button" onClick={() => setDialog({ kind: 'none' })}>
              Done
            </button>
          </div>
        </Dialog>
      )}
      {dialog.kind === 'reset-password' && (
        <ConfirmDialog
          open
          title={`Reset ${dialog.person.displayName}’s password?`}
          body="They’ll be signed out everywhere and get a temporary password that they must change at their next sign-in. Two-step verification stays on."
          confirmLabel="Reset password"
          onClose={() => setDialog({ kind: 'none' })}
          onConfirm={() => {
            const person = dialog.person;
            api<{ temporaryPassword: string }>(`/admin/users/${person.id}/reset-password`, {
              method: 'POST',
            })
              .then((r) => {
                setDialog({
                  kind: 'secret',
                  person,
                  password: r.temporaryPassword,
                  created: false,
                });
                void load();
              })
              .catch((err: Error) => {
                setDialog({ kind: 'none' });
                setError(err.message);
              });
          }}
        />
      )}
      {dialog.kind === 'reset-mfa' && (
        <ConfirmDialog
          open
          title={`Turn off two-step verification for ${dialog.person.displayName}?`}
          body="Use this when they’ve lost their authenticator and recovery codes. They’ll be signed out and can sign in with just their password, then set it up again."
          confirmLabel="Turn off two-step"
          onClose={() => setDialog({ kind: 'none' })}
          onConfirm={() => {
            const person = dialog.person;
            setDialog({ kind: 'none' });
            void act(
              api(`/admin/users/${person.id}/reset-mfa`, { method: 'POST' }),
              `Two-step verification turned off for ${person.displayName}`,
            );
          }}
        />
      )}
      {dialog.kind === 'delete' && (
        <DeletePersonDialog
          person={dialog.person}
          onClose={() => setDialog({ kind: 'none' })}
          onDeleted={() => {
            setDialog({ kind: 'none' });
            void act(Promise.resolve(), `Deleted ${dialog.person.displayName}`);
          }}
        />
      )}
    </main>
  );
}

function AddPersonDialog({
  mailReady,
  onClose,
  onCreated,
  onAdded,
}: {
  mailReady: boolean;
  onClose: () => void;
  onCreated: (person: Person, temporaryPassword: string | null) => void;
  onAdded: (person: Person) => void;
}) {
  const [how, setHow] = useState<'invite' | 'temporary' | 'password'>(
    mailReady ? 'invite' : 'temporary',
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body = {
      displayName: formText(f, 'name').trim(),
      email: formText(f, 'email').trim(),
      isAdmin: f.get('admin') === 'on',
      ...(how === 'invite' && { invite: true }),
      ...(how === 'password' && {
        password: formText(f, 'password'),
        mustChangePassword: false,
      }),
    };
    setBusy(true);
    setError(null);
    api<Person & { temporaryPassword: string | null; invited: boolean }>('/admin/users', { body })
      .then((p) => {
        if (how === 'password') onAdded(p);
        else onCreated(p, p.temporaryPassword);
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="Add a person">
      <form className="form" onSubmit={submit}>
        <ErrorAlert message={error} />
        <div className="field">
          <label htmlFor="person-name">Name</label>
          <input
            id="person-name"
            name="name"
            type="text"
            required
            maxLength={100}
            autoComplete="off"
          />
        </div>
        <div className="field">
          <label htmlFor="person-email">Email</label>
          <input
            id="person-email"
            name="email"
            type="email"
            required
            maxLength={320}
            autoComplete="off"
          />
        </div>
        <fieldset className="scopes">
          <legend className="field-legend">How will they sign in?</legend>
          <label>
            <input
              type="radio"
              name="how"
              checked={how === 'invite'}
              disabled={!mailReady}
              onChange={() => setHow('invite')}
            />
            Email them an invitation to choose a password
          </label>
          {!mailReady && (
            <p className="meta" style={{ margin: '-4px 0 4px 26px' }}>
              Needs <Link href="/admin/email">email to be set up</Link>.
            </p>
          )}
          <label>
            <input
              type="radio"
              name="how"
              checked={how === 'temporary'}
              onChange={() => setHow('temporary')}
            />
            Give them a temporary password (they change it at first sign-in)
          </label>
          <label>
            <input
              type="radio"
              name="how"
              checked={how === 'password'}
              onChange={() => setHow('password')}
            />
            Set their password now
          </label>
        </fieldset>
        {how === 'password' && (
          <div className="field">
            <label htmlFor="person-password">Password</label>
            <input
              id="person-password"
              name="password"
              type="password"
              minLength={10}
              required
              autoComplete="new-password"
            />
          </div>
        )}
        <label className="checkbox-row">
          <input type="checkbox" name="admin" /> Administrator{' '}
          <span className="meta">(can manage people, storage and settings)</span>
        </label>
        <div className="actions">
          <button type="submit" className="button" disabled={busy}>
            {how === 'invite' ? 'Send invitation' : 'Add person'}
          </button>
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function EditPersonDialog({
  person,
  self,
  onClose,
  onSaved,
}: {
  person: Person;
  self: boolean;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [name, setName] = useState(person.displayName);
  const [email, setEmail] = useState(person.email);
  const [isAdmin, setIsAdmin] = useState(person.isAdmin);
  const [error, setError] = useState<string | null>(null);

  function save(e: FormEvent) {
    e.preventDefault();
    const body: Record<string, unknown> = {};
    if (name.trim() !== person.displayName) body.displayName = name.trim();
    if (email.trim() !== person.email) body.email = email.trim();
    if (isAdmin !== person.isAdmin) body.isAdmin = isAdmin;
    if (!Object.keys(body).length) return onClose();
    api(`/admin/users/${person.id}`, { method: 'PATCH', body })
      .then(() => onSaved(`Saved ${name.trim()}`))
      .catch((err: Error) => setError(err.message));
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={person.displayName} wide>
      <form className="form" onSubmit={save}>
        <ErrorAlert message={error} />
        <div className="two-col">
          <div className="field">
            <label htmlFor="edit-name">Name</label>
            <input
              id="edit-name"
              type="text"
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="edit-email">Email</label>
            <input
              id="edit-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
        </div>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={isAdmin}
            disabled={self && person.isAdmin}
            onChange={(e) => setIsAdmin(e.target.checked)}
          />
          Administrator
          {self && person.isAdmin && (
            <span className="meta">(another administrator can change this for you)</span>
          )}
        </label>
        <p className="meta" style={{ margin: 0 }}>
          Groups: {person.groups.length ? person.groups.map((g) => g.name).join(', ') : 'none'} ·{' '}
          <Link href="/admin/groups">Manage groups</Link>
        </p>
        <div className="actions">
          <button type="submit" className="button">
            Save
          </button>
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
      {person.space && (
        <>
          <h3 className="share-heading">Personal storage</h3>
          <p className="meta" style={{ marginTop: 0 }}>
            Using {formatSize(person.space.usedBytes)}.
          </p>
          <LimitsForm
            quotaBytes={person.space.quotaBytes}
            storagePool={person.space.storagePool}
            onSave={(body) =>
              api(`/admin/users/${person.id}`, { method: 'PATCH', body })
                .then(() => onSaved(`Saved ${person.displayName}’s storage limits`))
                .catch((err: Error) => setError(err.message))
            }
          />
        </>
      )}
    </Dialog>
  );
}

function DeletePersonDialog({
  person,
  onClose,
  onDeleted,
}: {
  person: Person;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={`Delete ${person.displayName}?`}>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          api(`/admin/users/${person.id}`, { method: 'DELETE' })
            .then(onDeleted)
            .catch((err: Error) => setError(err.message));
        }}
      >
        <ErrorAlert message={error} />
        <p style={{ margin: 0 }}>
          Their account and personal files (
          {person.space ? formatSize(person.space.usedBytes) : 'none'}) are deleted, and they lose
          access to every team space and share. Files they put in team spaces stay there, but public
          links they created stop working. This can’t be undone. To keep their files, disable the
          account instead.
        </p>
        <div className="field">
          <label htmlFor="confirm-email">Type their email to confirm</label>
          <input
            id="confirm-email"
            type="text"
            autoComplete="off"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
        </div>
        <div className="actions">
          <button
            type="submit"
            className="button danger solid"
            disabled={typed.trim().toLowerCase() !== person.email.toLowerCase()}
          >
            Delete account
          </button>
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** The provider accounts someone signs in with (CLOUD-15); administrators can remove them. */
function IdentitiesDialog({ person, onClose }: { person: Person; onClose: () => void }) {
  const toast = useToast();
  const [items, setItems] = useState<
    | {
        id: string;
        providerName: string;
        email: string | null;
        lastSignInAt: string | null;
        kind: 'sso' | 'directory';
      }[]
    | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    () =>
      Promise.all([
        api<
          { id: string; providerName: string; email: string | null; lastSignInAt: string | null }[]
        >(`/admin/users/${person.id}/identities`),
        // Directory accounts (LDAP / AD, CLOUD-16) are listed alongside.
        api<
          {
            id: string;
            directoryName: string;
            username: string | null;
            email: string | null;
            lastSignInAt: string | null;
          }[]
        >(`/admin/users/${person.id}/directory-accounts`),
      ]).then(
        ([sso, dirs]) =>
          setItems([
            ...sso.map((i) => ({ ...i, kind: 'sso' as const })),
            ...dirs.map((d) => ({
              id: d.id,
              providerName: d.directoryName,
              email: d.username ?? d.email,
              lastSignInAt: d.lastSignInAt,
              kind: 'directory' as const,
            })),
          ]),
        (err: Error) => setError(err.message),
      ),
    [person.id],
  );
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Connected accounts: ${person.displayName}`}
      description="Identity provider accounts this person can sign in with. Removing one stops it working until they connect it again."
    >
      <ErrorAlert message={error} />
      {items === null ? (
        <p className="meta">Loading…</p>
      ) : items.length === 0 ? (
        <p className="meta">None. They sign in with their password.</p>
      ) : (
        <ul className="share-list">
          {items.map((i) => (
            <li key={i.id}>
              <span className="grow">
                {i.providerName}
                <small>
                  {i.email ?? ''}
                  {i.lastSignInAt &&
                    ` · last used ${new Date(i.lastSignInAt).toLocaleDateString()}`}
                </small>
              </span>
              <button
                type="button"
                className="button danger small"
                onClick={() =>
                  void api(
                    i.kind === 'sso'
                      ? `/admin/users/${person.id}/identities/${i.id}`
                      : `/admin/users/${person.id}/directory-accounts/${i.id}`,
                    { method: 'DELETE' },
                  ).then(
                    () => {
                      toast.show(`Removed ${i.providerName} from ${person.displayName}`);
                      void load();
                    },
                    (err: Error) => setError(err.message),
                  )
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="dialog-footer">
        <button type="button" className="button secondary" onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>
  );
}
