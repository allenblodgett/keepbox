'use client';

import { KeyRound, Link2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';

interface Identity {
  id: string;
  providerName: string;
  providerSlug: string;
  email: string | null;
  createdAt: string;
  lastSignInAt: string | null;
}

/**
 * Account → Security → Connected accounts (CLOUD-15): sign in with an
 * organisation account. Connecting proves both sides: you're signed in here,
 * and you sign in at the provider.
 */
export function ConnectedAccounts() {
  const toast = useToast();
  const [providers, setProviders] = useState<{ slug: string; name: string }[]>([]);
  const [mine, setMine] = useState<{ identities: Identity[]; hasPassword: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Directories (LDAP / AD, CLOUD-16): connected with the directory's own password. */
  const [dirs, setDirs] = useState<{
    directories: { id: string; name: string }[];
    accounts: {
      id: string;
      directoryName: string;
      username: string | null;
      email: string | null;
    }[];
  }>({ directories: [], accounts: [] });
  const [connecting, setConnecting] = useState<string | null>(null);

  const load = () =>
    api<{ identities: Identity[]; hasPassword: boolean }>('/auth/identities').then(
      setMine,
      (err: Error) => setError(err.message),
    );
  const loadDirs = () => api<typeof dirs>('/auth/directories').then(setDirs, () => {});
  useEffect(() => {
    void load();
    void loadDirs();
    api<{ slug: string; name: string }[]>('/auth/sso/providers').then(setProviders, () => {});
    // Back from connecting at the provider.
    const params = new URLSearchParams(window.location.search);
    if (params.get('linked')) toast.show('Connected. You can now sign in with that account.');
    if (params.get('sso_error') === 'already_linked')
      setError('That account is already connected to someone else’s Keepbox account.');
  }, [toast]);

  if (
    providers.length === 0 &&
    (mine?.identities.length ?? 0) === 0 &&
    dirs.directories.length === 0 &&
    dirs.accounts.length === 0
  )
    return null;

  const connect = (slug: string) =>
    api<{ url: string }>(`/auth/sso/${slug}/link`, { method: 'POST' }).then(
      ({ url }) => {
        window.location.href = url;
      },
      (err: Error) => setError(err.message),
    );
  const disconnect = (i: Identity) =>
    api(`/auth/identities/${i.id}`, { method: 'DELETE' }).then(
      () => {
        toast.show(`Disconnected ${i.providerName}`);
        void load();
      },
      (err: Error) => setError(err.message),
    );

  const connected = new Set(mine?.identities.map((i) => i.providerSlug));
  const onlyWay = mine && !mine.hasPassword && mine.identities.length + dirs.accounts.length === 1;
  const connectedDirs = new Set(dirs.accounts.map((a) => a.directoryName));

  return (
    <section className="section" aria-labelledby="connected-heading">
      <h2 id="connected-heading">Connected accounts</h2>
      <p className="meta">Sign in with your organisation’s account instead of a password.</p>
      <ErrorAlert message={error} />
      <ul className="share-list">
        {mine?.identities.map((i) => (
          <li key={i.id}>
            <span className="avatar small" aria-hidden="true">
              <KeyRound size={14} />
            </span>
            <span className="grow">
              {i.providerName}
              <small>
                {i.email ?? 'Connected'}
                {i.lastSignInAt && ` · last used ${new Date(i.lastSignInAt).toLocaleDateString()}`}
              </small>
            </span>
            <button
              type="button"
              className="button ghost small"
              disabled={!!onlyWay}
              title={onlyWay ? 'This is your only way to sign in' : undefined}
              onClick={() => void disconnect(i)}
            >
              Disconnect
            </button>
          </li>
        ))}
        {dirs.accounts.map((a) => (
          <li key={a.id}>
            <span className="avatar small" aria-hidden="true">
              <KeyRound size={14} />
            </span>
            <span className="grow">
              {a.directoryName}
              <small>{a.username ?? a.email ?? 'Connected'}</small>
            </span>
            <button
              type="button"
              className="button ghost small"
              disabled={!!onlyWay}
              onClick={() =>
                void api(`/auth/directory-accounts/${a.id}`, { method: 'DELETE' }).then(
                  () => {
                    toast.show(`Disconnected ${a.directoryName}`);
                    void loadDirs();
                  },
                  (err: Error) => setError(err.message),
                )
              }
            >
              Disconnect
            </button>
          </li>
        ))}
        {dirs.directories
          .filter((d) => !connectedDirs.has(d.name))
          .map((d) => (
            <li key={d.id} className="directory-connect">
              <span className="avatar small" aria-hidden="true">
                <Link2 size={14} />
              </span>
              <span className="grow">
                {d.name}
                <small>Not connected</small>
              </span>
              {connecting === d.id ? (
                <form
                  className="inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const form = new FormData(e.currentTarget);
                    void api(`/auth/directories/${d.id}/link`, {
                      body: { username: form.get('username'), password: form.get('password') },
                    }).then(
                      () => {
                        setConnecting(null);
                        toast.show(
                          `Connected ${d.name}. You can now sign in with your directory password.`,
                        );
                        void loadDirs();
                      },
                      (err: Error) => setError(err.message),
                    );
                  }}
                >
                  <input
                    name="username"
                    aria-label={`${d.name} username`}
                    placeholder="Username"
                    required
                    autoComplete="off"
                  />
                  <input
                    name="password"
                    type="password"
                    aria-label={`${d.name} password`}
                    placeholder="Password"
                    required
                    autoComplete="off"
                  />
                  <button type="submit" className="button small">
                    Connect
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  className="button secondary small"
                  onClick={() => setConnecting(d.id)}
                >
                  Connect
                </button>
              )}
            </li>
          ))}
        {providers
          .filter((p) => !connected.has(p.slug))
          .map((p) => (
            <li key={p.slug}>
              <span className="avatar small" aria-hidden="true">
                <Link2 size={14} />
              </span>
              <span className="grow">
                {p.name}
                <small>Not connected</small>
              </span>
              <button
                type="button"
                className="button secondary small"
                onClick={() => void connect(p.slug)}
              >
                Connect
              </button>
            </li>
          ))}
      </ul>
      {onlyWay && (
        <p className="meta">
          You sign in through {mine.identities[0]?.providerName ?? dirs.accounts[0]?.directoryName};
          this account has no Keepbox password.
        </p>
      )}
    </section>
  );
}
