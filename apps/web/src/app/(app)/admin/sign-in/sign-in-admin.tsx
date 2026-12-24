'use client';

import {
  CircleAlert,
  CircleCheck,
  Copy,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { ConfirmDialog } from '../../files/dialogs';
import { DirectoriesAdmin } from './directories-admin';

interface Provider {
  id: string;
  slug: string;
  name: string;
  issuer: string;
  clientId: string;
  hasSecret: boolean;
  scopes: string;
  enabled: boolean;
  autoCreate: boolean;
  trustEmail: boolean;
  selectAccount: boolean;
  allowedDomains: string[];
  linkByEmail: boolean;
  groupsClaim: string;
  groupSync: 'off' | 'existing' | 'create';
  adminGroup: string | null;
  endSession: boolean;
  redirectUri: string;
  lastCheckAt: string | null;
  lastCheckError: string | null;
}

type Draft = Omit<
  Provider,
  'id' | 'hasSecret' | 'redirectUri' | 'lastCheckAt' | 'lastCheckError' | 'allowedDomains'
> & {
  allowedDomains: string;
  clientSecret: string;
};

const EMPTY: Draft = {
  slug: '',
  name: '',
  issuer: '',
  clientId: '',
  clientSecret: '',
  scopes: 'openid email profile',
  enabled: true,
  autoCreate: true,
  trustEmail: false,
  selectAccount: false,
  allowedDomains: '',
  linkByEmail: false,
  groupsClaim: 'groups',
  groupSync: 'off',
  adminGroup: '',
  endSession: true,
};

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

/**
 * Admin → Sign-in (CLOUD-15): identity providers people can sign in with
 * (OpenID Connect: Keycloak, Microsoft Entra ID, Google, Okta, Authentik…).
 */
export function SignInAdmin() {
  const toast = useToast();
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; draft: Draft } | null>(null);
  const [removing, setRemoving] = useState<Provider | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () =>
    api<Provider[]>('/admin/sso/providers').then(setProviders, (err: Error) =>
      setError(err.message),
    );
  useEffect(() => {
    void load();
  }, []);

  const edit = (p: Provider | null) =>
    setEditing(
      p
        ? {
            id: p.id,
            draft: {
              ...p,
              clientSecret: '',
              allowedDomains: p.allowedDomains.join(', '),
              adminGroup: p.adminGroup ?? '',
            },
          }
        : { id: null, draft: EMPTY },
    );

  function save(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const d = editing.draft;
    setBusy(true);
    setError(null);
    const body = {
      ...d,
      allowedDomains: d.allowedDomains.split(/[\s,]+/).filter(Boolean),
      adminGroup: d.adminGroup?.trim() || null,
      // Editing: an empty box keeps the stored secret.
      ...(editing.id && !d.clientSecret ? { clientSecret: undefined } : {}),
    };
    (editing.id
      ? api<Provider>(`/admin/sso/providers/${editing.id}`, { method: 'PUT', body })
      : api<Provider>('/admin/sso/providers', { body })
    )
      .then(async (p) => {
        setEditing(null);
        await load();
        toast.show(
          p.lastCheckError
            ? `Saved, but ${p.name} didn’t answer`
            : `${p.name} is ready for sign-in`,
          p.lastCheckError ? { tone: 'error' } : {},
        );
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  }

  const check = (p: Provider) =>
    api<Provider>(`/admin/sso/providers/${p.id}/check`, { method: 'POST' }).then(
      () => void load(),
      (err: Error) => setError(err.message),
    );

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setEditing((e) => (e ? { ...e, draft: { ...e.draft, [key]: value } } : e));

  const redirectFor = (slug: string) =>
    `${typeof window === 'undefined' ? '' : window.location.origin}/api/v1/auth/sso/${slug || 'short-name'}/callback`;

  const redirectShown = editing
    ? editing.id && editing.draft.slug === providers?.find((p) => p.id === editing.id)?.slug
      ? (providers.find((p) => p.id === editing.id)?.redirectUri ?? '')
      : redirectFor(editing.draft.slug)
    : '';

  return (
    <main className="explorer admin-page settings-page">
      <div className="explorer-header">
        <div className="header-row">
          <h1 className="page-title">Sign-in</h1>
          <span className="grow" />
          {!editing && (
            <button type="button" className="button" onClick={() => edit(null)}>
              <Plus size={16} /> Add a provider
            </button>
          )}
        </div>
        <p className="meta" style={{ margin: 0 }}>
          Let people sign in with your organisation’s accounts: identity providers through OpenID
          Connect (Keycloak, Microsoft Entra ID, Google Workspace, Okta, Authentik…), and LDAP or
          Active Directory below. Passwords keep working alongside.
        </p>
      </div>
      <ErrorAlert message={error} />

      {!editing &&
        providers?.map((p) => (
          <section key={p.id} className="settings-section sso-provider" aria-label={p.name}>
            <div
              className={`status-banner ${!p.enabled ? 'off' : p.lastCheckError ? 'off' : 'ok'}`}
              role="status"
            >
              {p.enabled && !p.lastCheckError ? (
                <CircleCheck size={18} />
              ) : (
                <CircleAlert size={18} />
              )}
              <span className="grow">
                <strong>{p.name}</strong>
                {!p.enabled
                  ? ' (turned off)'
                  : p.lastCheckError
                    ? ' can’t be reached'
                    : ' is ready'}
                <small>
                  {p.issuer}
                  {p.lastCheckAt && ` · checked ${new Date(p.lastCheckAt).toLocaleString()}`}
                  {p.lastCheckError && `: ${p.lastCheckError}`}
                </small>
              </span>
              <button type="button" className="button ghost" onClick={() => void check(p)}>
                <RefreshCw size={16} /> Check
              </button>
              <button type="button" className="button ghost" onClick={() => edit(p)}>
                <Pencil size={16} /> Edit
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Remove ${p.name}`}
                onClick={() => setRemoving(p)}
              >
                <Trash2 size={18} />
              </button>
            </div>
            <ul className="provider-facts">
              <li>
                {p.autoCreate
                  ? 'Creates accounts at first sign-in'
                  : 'Only existing accounts can sign in'}
              </li>
              {p.trustEmail && <li>Trusts its email addresses</li>}
              {p.selectAccount && <li>Asks which account every time</li>}
              {p.allowedDomains.length > 0 && (
                <li>Only {p.allowedDomains.map((d) => `@${d}`).join(', ')}</li>
              )}
              {p.groupSync !== 'off' && (
                <li>
                  Groups from “{p.groupsClaim}”
                  {p.groupSync === 'create' ? ', created as needed' : ', matching existing groups'}
                </li>
              )}
              {p.adminGroup && <li>“{p.adminGroup}” members are administrators</li>}
              {p.linkByEmail && <li>Connects to existing accounts by verified email</li>}
            </ul>
          </section>
        ))}

      {!editing && providers?.length === 0 && (
        <div className="empty-state">
          <KeyRound size={48} strokeWidth={1.2} />
          <h2>No identity providers yet</h2>
          <p style={{ margin: 0 }}>People sign in with their Keepbox password.</p>
        </div>
      )}

      {editing && (
        <form className="settings-section form" onSubmit={save} aria-label="Identity provider">
          <h2 className="section-title">
            {editing.id ? `Edit ${editing.draft.name}` : 'Add an identity provider'}
          </h2>
          <div className="field-row">
            <div className="field">
              <label htmlFor="sso-name">Name on the sign-in button</label>
              <input
                id="sso-name"
                required
                maxLength={60}
                placeholder="Company account"
                value={editing.draft.name}
                onChange={(e) => {
                  set('name', e.target.value);
                  if (!editing.id) set('slug', slugify(e.target.value));
                }}
              />
            </div>
            <div className="field">
              <label htmlFor="sso-slug">Short name (in addresses)</label>
              <input
                id="sso-slug"
                required
                pattern="[a-z0-9][a-z0-9-]{0,39}"
                value={editing.draft.slug}
                onChange={(e) => set('slug', slugify(e.target.value))}
              />
            </div>
          </div>
          <div className="field">
            <label htmlFor="sso-issuer">Issuer URL</label>
            <input
              id="sso-issuer"
              type="url"
              required
              placeholder="https://login.example.com/realms/company"
              value={editing.draft.issuer}
              onChange={(e) => set('issuer', e.target.value)}
            />
            <p className="meta" style={{ margin: 0 }}>
              Keepbox reads its settings from /.well-known/openid-configuration there.
            </p>
          </div>
          <div className="field">
            <span className="label">Redirect URI to register with the provider</span>
            <div className="copy-row">
              <code>{redirectShown}</code>
              <button
                type="button"
                className="icon-btn"
                aria-label="Copy redirect URI"
                onClick={() =>
                  void navigator.clipboard.writeText(redirectShown).then(() => toast.show('Copied'))
                }
              >
                <Copy size={16} />
              </button>
            </div>
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="sso-client">Client ID</label>
              <input
                id="sso-client"
                required
                value={editing.draft.clientId}
                onChange={(e) => set('clientId', e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="sso-secret">Client secret</label>
              <input
                id="sso-secret"
                type="password"
                autoComplete="new-password"
                placeholder={
                  editing.id
                    ? providers?.find((p) => p.id === editing.id)?.hasSecret
                      ? 'Unchanged'
                      : 'None (public client)'
                    : ''
                }
                value={editing.draft.clientSecret}
                onChange={(e) => set('clientSecret', e.target.value)}
              />
            </div>
          </div>

          <fieldset className="settings-section scopes">
            <legend className="section-title">Accounts</legend>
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
                checked={editing.draft.trustEmail}
                onChange={(e) => set('trustEmail', e.target.checked)}
              />{' '}
              Trust this provider’s email addresses
            </label>
            <p className="meta" style={{ margin: 0 }}>
              For Microsoft Entra ID and other providers that don’t mark addresses as verified. Only
              for a directory you control.
            </p>
            <label>
              <input
                type="checkbox"
                checked={editing.draft.selectAccount}
                onChange={(e) => set('selectAccount', e.target.checked)}
              />{' '}
              Ask which account to use every time
            </label>
            <p className="meta" style={{ margin: 0 }}>
              Shows the provider’s account picker, so someone with several accounts there (or a
              shared computer) can choose, instead of being signed in as whoever the browser
              remembers.
            </p>
            <div className="field">
              <label htmlFor="sso-domains">Only these email domains (optional)</label>
              <input
                id="sso-domains"
                placeholder="example.com, example.org"
                value={editing.draft.allowedDomains}
                onChange={(e) => set('allowedDomains', e.target.value)}
              />
            </div>
            <label>
              <input
                type="checkbox"
                checked={editing.draft.linkByEmail}
                onChange={(e) => set('linkByEmail', e.target.checked)}
              />{' '}
              Connect to existing accounts with the same verified email
            </label>
            <p className="meta" style={{ margin: 0 }}>
              Only if you trust this provider with every address it vouches for. Otherwise people
              connect their account themselves under Security settings.
            </p>
          </fieldset>

          <fieldset className="settings-section scopes">
            <legend className="section-title">Groups and administrators</legend>
            {(
              [
                ['off', 'Don’t use the provider’s groups'],
                ['existing', 'Add people to Keepbox groups with the same names'],
                ['create', 'Add people to groups with the same names, creating missing ones'],
              ] as const
            ).map(([value, label]) => (
              <label key={value}>
                <input
                  type="radio"
                  name="group-sync"
                  checked={editing.draft.groupSync === value}
                  onChange={() => set('groupSync', value)}
                />{' '}
                {label}
              </label>
            ))}
            <div className="field-row">
              <div className="field">
                <label htmlFor="sso-claim">Groups claim</label>
                <input
                  id="sso-claim"
                  value={editing.draft.groupsClaim}
                  onChange={(e) => set('groupsClaim', e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="sso-admin">Administrators group (optional)</label>
                <input
                  id="sso-admin"
                  placeholder="cloud-admins"
                  value={editing.draft.adminGroup ?? ''}
                  onChange={(e) => set('adminGroup', e.target.value)}
                />
              </div>
            </div>
            <p className="meta" style={{ margin: 0 }}>
              Memberships and administrator rights that come from the provider follow it at each
              sign-in. Ones given in Keepbox are never removed.
            </p>
          </fieldset>

          <details>
            <summary>Advanced</summary>
            <div className="field" style={{ marginTop: 10 }}>
              <label htmlFor="sso-scopes">Scopes</label>
              <input
                id="sso-scopes"
                value={editing.draft.scopes}
                onChange={(e) => set('scopes', e.target.value)}
              />
            </div>
            <label style={{ display: 'block', marginTop: 10 }}>
              <input
                type="checkbox"
                checked={editing.draft.endSession}
                onChange={(e) => set('endSession', e.target.checked)}
              />{' '}
              Signing out of Keepbox also signs out at the provider
            </label>
            <label style={{ display: 'block', marginTop: 6 }}>
              <input
                type="checkbox"
                checked={editing.draft.enabled}
                onChange={(e) => set('enabled', e.target.checked)}
              />{' '}
              Offer this provider on the sign-in page
            </label>
          </details>

          <div className="actions">
            <button type="button" className="button secondary" onClick={() => setEditing(null)}>
              Cancel
            </button>
            <button type="submit" className="button" disabled={busy}>
              {busy ? 'Checking…' : editing.id ? 'Save' : 'Add provider'}
            </button>
          </div>
        </form>
      )}

      {!editing && <DirectoriesAdmin />}

      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.name ?? ''}?`}
        body="People who sign in only through it will no longer be able to sign in. Their accounts and files stay."
        confirmLabel="Remove provider"
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          const p = removing!;
          setRemoving(null);
          void api(`/admin/sso/providers/${p.id}`, { method: 'DELETE' }).then(
            () => {
              toast.show(`Removed ${p.name}`);
              void load();
            },
            (err: Error) => setError(err.message),
          );
        }}
      />
    </main>
  );
}
