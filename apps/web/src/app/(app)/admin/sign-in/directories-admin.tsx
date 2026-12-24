'use client';

import {
  CircleAlert,
  CircleCheck,
  FolderTree,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Zap,
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { ConfirmDialog } from '../../files/dialogs';

interface Directory {
  id: string;
  name: string;
  url: string;
  startTls: boolean;
  caCert: string | null;
  bindDn: string;
  userBaseDn: string;
  userFilter: string;
  loginAttribute: string;
  idAttribute: string;
  emailAttribute: string;
  nameAttribute: string;
  groupBaseDn: string | null;
  groupFilter: string;
  groupMemberAttribute: string;
  groupNameAttribute: string;
  groupSync: 'off' | 'existing' | 'create';
  adminGroup: string | null;
  autoCreate: boolean;
  linkByEmail: boolean;
  deprovision: 'disable' | 'none';
  syncIntervalMinutes: number;
  enabled: boolean;
  lastSyncAt: string | null;
  lastSyncResult: string | null;
  lastSyncError: string | null;
}
type Draft = Omit<Directory, 'id' | 'lastSyncAt' | 'lastSyncResult' | 'lastSyncError'> & {
  bindPassword: string;
};

const PRESETS = {
  openldap: {
    userFilter: '(objectClass=inetOrgPerson)',
    loginAttribute: 'uid',
    idAttribute: 'entryUUID',
    emailAttribute: 'mail',
    nameAttribute: 'cn',
    groupFilter: '(objectClass=groupOfNames)',
    groupMemberAttribute: 'member',
    groupNameAttribute: 'cn',
  },
  ad: {
    userFilter: '(&(objectClass=user)(objectCategory=person))',
    loginAttribute: 'sAMAccountName',
    idAttribute: 'objectGUID',
    emailAttribute: 'mail',
    nameAttribute: 'displayName',
    groupFilter: '(objectClass=group)',
    groupMemberAttribute: 'member',
    groupNameAttribute: 'cn',
  },
} as const;

const EMPTY: Draft = {
  name: '',
  url: 'ldaps://',
  startTls: false,
  caCert: null,
  bindDn: '',
  bindPassword: '',
  userBaseDn: '',
  groupBaseDn: '',
  ...PRESETS.openldap,
  groupSync: 'existing',
  adminGroup: '',
  autoCreate: true,
  linkByEmail: false,
  deprovision: 'disable',
  syncIntervalMinutes: 60,
  enabled: true,
};

const FIELDS: [keyof Draft, string, string?][] = [
  ['userFilter', 'People filter'],
  ['loginAttribute', 'Sign-in name attribute'],
  ['idAttribute', 'Unique ID attribute'],
  ['emailAttribute', 'Email attribute'],
  ['nameAttribute', 'Display name attribute'],
  ['groupFilter', 'Group filter'],
  ['groupMemberAttribute', 'Group member attribute'],
  ['groupNameAttribute', 'Group name attribute'],
];

/** Admin → Sign-in → Directories (CLOUD-16): LDAP and Active Directory. */
export function DirectoriesAdmin() {
  const toast = useToast();
  const [items, setItems] = useState<Directory[] | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; draft: Draft } | null>(null);
  const [removing, setRemoving] = useState<Directory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = () =>
    api<Directory[]>('/admin/directories').then(setItems, (err: Error) => setError(err.message));
  useEffect(() => {
    void load();
  }, []);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) =>
    setEditing((e) => (e ? { ...e, draft: { ...e.draft, [k]: v } } : e));

  function save(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    setBusy('save');
    setError(null);
    const d = editing.draft;
    const body = {
      ...d,
      groupBaseDn: d.groupBaseDn?.trim() || null,
      adminGroup: d.adminGroup?.trim() || null,
      caCert: d.caCert?.trim() || null,
      bindPassword: d.bindPassword || undefined,
    };
    (editing.id
      ? api<Directory>(`/admin/directories/${editing.id}`, { method: 'PUT', body })
      : api<Directory>('/admin/directories', { body })
    )
      .then(async (dir) => {
        setEditing(null);
        await load();
        await test(dir);
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(null));
  }

  const test = (d: Pick<Directory, 'id' | 'name'>) =>
    api<{ people: number; groups: number }>(`/admin/directories/${d.id}/test`, {
      method: 'POST',
    }).then(
      (r) => toast.show(`${d.name}: found ${r.people} people and ${r.groups} groups`),
      (err: Error) => setError(`${d.name}: ${err.message}`),
    );
  const sync = (d: Directory) => {
    setBusy(d.id);
    return api<{ people: number; updated: number; disabled: number }>(
      `/admin/directories/${d.id}/sync`,
      {
        method: 'POST',
      },
    )
      .then((r) =>
        toast.show(`Synced ${r.people} people: ${r.updated} updated, ${r.disabled} disabled`),
      )
      .catch((err: Error) => setError(err.message))
      .finally(() => {
        setBusy(null);
        void load();
      });
  };

  return (
    <section className="directories" aria-labelledby="directories-heading">
      <div className="header-row" style={{ marginTop: 28 }}>
        <h2 id="directories-heading" className="section-title" style={{ margin: 0 }}>
          Directories (LDAP and Active Directory)
        </h2>
        <span className="grow" />
        {!editing && (
          <button
            type="button"
            className="button secondary"
            onClick={() => setEditing({ id: null, draft: EMPTY })}
          >
            <Plus size={16} /> Add a directory
          </button>
        )}
      </div>
      <p className="meta">
        People sign in with their directory password, which the directory checks; Keepbox never
        stores it. Accounts are kept in step every few minutes: names, groups (including groups
        inside groups) and who has left. SAML identity providers connect through a broker such as
        Keycloak (see the documentation).
      </p>
      <ErrorAlert message={error} />

      {!editing &&
        items?.map((d) => (
          <section key={d.id} className="settings-section sso-provider" aria-label={d.name}>
            <div
              className={`status-banner ${!d.enabled || d.lastSyncError ? 'off' : 'ok'}`}
              role="status"
            >
              {d.enabled && !d.lastSyncError ? (
                <CircleCheck size={18} />
              ) : (
                <CircleAlert size={18} />
              )}
              <span className="grow">
                <strong>{d.name}</strong>
                {!d.enabled ? ' (turned off)' : d.lastSyncError ? ': the last sync stopped' : ''}
                <small>
                  {d.url}
                  {d.lastSyncAt && ` · synced ${new Date(d.lastSyncAt).toLocaleString()}`}
                  {d.lastSyncError
                    ? `: ${d.lastSyncError}`
                    : d.lastSyncResult
                      ? `: ${d.lastSyncResult}`
                      : ''}
                </small>
              </span>
              <button type="button" className="button ghost" onClick={() => void test(d)}>
                <Zap size={16} /> Test
              </button>
              <button
                type="button"
                className="button ghost"
                disabled={busy === d.id}
                onClick={() => void sync(d)}
              >
                <RefreshCw size={16} /> {busy === d.id ? 'Syncing…' : 'Sync now'}
              </button>
              <button
                type="button"
                className="button ghost"
                onClick={() =>
                  setEditing({
                    id: d.id,
                    draft: {
                      ...d,
                      bindPassword: '',
                      groupBaseDn: d.groupBaseDn ?? '',
                      adminGroup: d.adminGroup ?? '',
                    },
                  })
                }
              >
                <Pencil size={16} /> Edit
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Remove ${d.name}`}
                onClick={() => setRemoving(d)}
              >
                <Trash2 size={18} />
              </button>
            </div>
          </section>
        ))}

      {!editing && items?.length === 0 && (
        <p className="meta">
          <FolderTree size={14} /> No directories yet.
        </p>
      )}

      {editing && (
        <form className="settings-section form" onSubmit={save} aria-label="Directory">
          <h2 className="section-title">
            {editing.id ? `Edit ${editing.draft.name}` : 'Add a directory'}
          </h2>
          <div className="preset-row">
            <span className="meta">Fill in typical settings for</span>
            <button
              type="button"
              className="button ghost small"
              onClick={() =>
                setEditing((e) => e && { ...e, draft: { ...e.draft, ...PRESETS.openldap } })
              }
            >
              OpenLDAP
            </button>
            <button
              type="button"
              className="button ghost small"
              onClick={() => setEditing((e) => e && { ...e, draft: { ...e.draft, ...PRESETS.ad } })}
            >
              Active Directory
            </button>
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="dir-name">Name</label>
              <input
                id="dir-name"
                required
                maxLength={60}
                value={editing.draft.name}
                onChange={(e) => set('name', e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="dir-url">Address</label>
              <input
                id="dir-url"
                required
                placeholder="ldaps://dc1.example.com:636"
                value={editing.draft.url}
                onChange={(e) => set('url', e.target.value)}
              />
            </div>
          </div>
          <label>
            <input
              type="checkbox"
              checked={editing.draft.startTls}
              onChange={(e) => set('startTls', e.target.checked)}
            />{' '}
            Use StartTLS (for ldap:// addresses)
          </label>
          <div className="field-row">
            <div className="field">
              <label htmlFor="dir-bind">Service account (bind DN)</label>
              <input
                id="dir-bind"
                required
                placeholder="cn=cloud-reader,ou=service,dc=example,dc=com"
                value={editing.draft.bindDn}
                onChange={(e) => set('bindDn', e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="dir-bind-pw">Service account password</label>
              <input
                id="dir-bind-pw"
                type="password"
                autoComplete="new-password"
                required={!editing.id}
                placeholder={editing.id ? 'Unchanged' : ''}
                value={editing.draft.bindPassword}
                onChange={(e) => set('bindPassword', e.target.value)}
              />
            </div>
          </div>
          <p className="meta" style={{ margin: 0 }}>
            Use a read-only account: Keepbox only looks people and groups up.
          </p>
          <div className="field-row">
            <div className="field">
              <label htmlFor="dir-users">People base DN</label>
              <input
                id="dir-users"
                required
                placeholder="ou=people,dc=example,dc=com"
                value={editing.draft.userBaseDn}
                onChange={(e) => set('userBaseDn', e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="dir-groups">Groups base DN (optional)</label>
              <input
                id="dir-groups"
                placeholder="ou=groups,dc=example,dc=com"
                value={editing.draft.groupBaseDn ?? ''}
                onChange={(e) => set('groupBaseDn', e.target.value)}
              />
            </div>
          </div>

          <fieldset className="settings-section scopes">
            <legend className="section-title">Accounts and groups</legend>
            <label>
              <input
                type="checkbox"
                checked={editing.draft.autoCreate}
                onChange={(e) => set('autoCreate', e.target.checked)}
              />{' '}
              Create a Keepbox account at someone’s first sign-in
            </label>
            <label>
              <input
                type="checkbox"
                checked={editing.draft.linkByEmail}
                onChange={(e) => set('linkByEmail', e.target.checked)}
              />{' '}
              Connect to existing accounts with the same email
            </label>
            <label>
              <input
                type="checkbox"
                checked={editing.draft.deprovision === 'disable'}
                onChange={(e) => set('deprovision', e.target.checked ? 'disable' : 'none')}
              />{' '}
              Disable accounts of people who leave the directory (they come back if they return)
            </label>
            {(
              [
                ['off', 'Don’t use directory groups'],
                ['existing', 'Add people to Keepbox groups with the same names'],
                ['create', 'Add people to groups with the same names, creating missing ones'],
              ] as const
            ).map(([value, label]) => (
              <label key={value}>
                <input
                  type="radio"
                  name="dir-group-sync"
                  checked={editing.draft.groupSync === value}
                  onChange={() => set('groupSync', value)}
                />{' '}
                {label}
              </label>
            ))}
            <div className="field-row">
              <div className="field">
                <label htmlFor="dir-admin">Administrators group (optional)</label>
                <input
                  id="dir-admin"
                  value={editing.draft.adminGroup ?? ''}
                  onChange={(e) => set('adminGroup', e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="dir-interval">Sync every (minutes)</label>
                <input
                  id="dir-interval"
                  type="number"
                  min={5}
                  max={10080}
                  value={editing.draft.syncIntervalMinutes}
                  onChange={(e) => set('syncIntervalMinutes', Number(e.target.value))}
                />
              </div>
            </div>
          </fieldset>

          <details>
            <summary>Attributes and filters</summary>
            <div className="field-row" style={{ marginTop: 10 }}>
              {FIELDS.map(([key, label]) => (
                <div className="field" key={key}>
                  <label htmlFor={`dir-${key}`}>{label}</label>
                  <input
                    id={`dir-${key}`}
                    value={String(editing.draft[key] ?? '')}
                    onChange={(e) => set(key, e.target.value as never)}
                  />
                </div>
              ))}
            </div>
            <div className="field" style={{ marginTop: 10 }}>
              <label htmlFor="dir-ca">Trusted certificate authority (PEM, optional)</label>
              <textarea
                id="dir-ca"
                rows={4}
                placeholder="-----BEGIN CERTIFICATE-----"
                value={editing.draft.caCert ?? ''}
                onChange={(e) => set('caCert', e.target.value)}
              />
            </div>
            <label style={{ display: 'block', marginTop: 10 }}>
              <input
                type="checkbox"
                checked={editing.draft.enabled}
                onChange={(e) => set('enabled', e.target.checked)}
              />{' '}
              Use this directory for sign-in and sync
            </label>
          </details>

          <div className="actions">
            <button type="button" className="button secondary" onClick={() => setEditing(null)}>
              Cancel
            </button>
            <button type="submit" className="button" disabled={busy === 'save'}>
              {busy === 'save' ? 'Saving…' : editing.id ? 'Save' : 'Add directory'}
            </button>
          </div>
        </form>
      )}

      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.name ?? ''}?`}
        body="People who sign in only with this directory will no longer be able to sign in. Their accounts and files stay, and nobody is disabled."
        confirmLabel="Remove directory"
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          const d = removing!;
          setRemoving(null);
          void api(`/admin/directories/${d.id}`, { method: 'DELETE' }).then(
            () => {
              toast.show(`Removed ${d.name}`);
              void load();
            },
            (err: Error) => setError(err.message),
          );
        }}
      />
    </section>
  );
}
