'use client';

import { Bot, Plus } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { CreateTokenForm, TokenList, type TokenInfo } from '../../../../components/access-tokens';
import { ErrorAlert } from '../../../../components/auth-card';
import { useToast } from '../../../../components/ui';
import { api, formText } from '../../../../lib/api';
import { OAuthApps } from './oauth-apps';

interface ServiceAccount {
  id: string;
  name: string;
  email: string;
  status: string;
  tokens: TokenInfo[];
}

/** Administration → Automation (CLOUD-7): service accounts and their tokens. */
export function AutomationAdmin() {
  const toast = useToast();
  const [accounts, setAccounts] = useState<ServiceAccount[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [tokenFor, setTokenFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    () =>
      api<ServiceAccount[]>('/admin/service-accounts').then(setAccounts, (err: Error) =>
        setError(err.message),
      ),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const add = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const name = formText(new FormData(e.currentTarget), 'name');
    api('/admin/service-accounts', { body: { name } }).then(
      () => {
        setAdding(false);
        toast.show(`Created “${name}”`);
        void load();
      },
      (err: Error) => setError(err.message),
    );
  };

  return (
    <main className="explorer admin-page settings-page">
      <div className="explorer-header">
        <div className="header-row">
          <h1 className="page-title">Automation</h1>
          <span className="grow" />
          {!adding && (
            <button type="button" className="button" onClick={() => setAdding(true)}>
              <Plus size={16} /> Add a service account
            </button>
          )}
        </div>
        <p className="meta" style={{ margin: 0 }}>
          Service accounts are for scripts and integrations that shouldn’t act as a person: share
          folders or team spaces with them like with anyone, and give them access tokens. They have
          no password and can’t sign in. The API is described at{' '}
          <a href="/api/v1/openapi.json">/api/v1/openapi.json</a>.
        </p>
      </div>
      <ErrorAlert message={error} />

      {adding && (
        <form className="settings-section form" onSubmit={add} aria-label="New service account">
          <div className="field">
            <label htmlFor="sa-name">Name</label>
            <input id="sa-name" name="name" required maxLength={100} placeholder="Nightly backup" />
          </div>
          <div className="actions">
            <button type="button" className="button secondary" onClick={() => setAdding(false)}>
              Cancel
            </button>
            <button type="submit" className="button">
              Create
            </button>
          </div>
        </form>
      )}

      {accounts?.length === 0 && !adding && (
        <div className="empty-state">
          <Bot size={48} strokeWidth={1.2} />
          <h2>No service accounts yet</h2>
        </div>
      )}

      {accounts?.map((a) => (
        <section key={a.id} className="settings-section" aria-label={a.name}>
          <div className="header-row">
            <h2 className="section-title" style={{ margin: 0 }}>
              <Bot size={16} /> {a.name}
            </h2>
            <span className="grow" />
            {tokenFor !== a.id && (
              <button
                type="button"
                className="button secondary small"
                onClick={() => setTokenFor(a.id)}
              >
                <Plus size={14} /> New token
              </button>
            )}
          </div>
          <p className="meta">Share with it as “{a.name}”.</p>
          <TokenList
            tokens={a.tokens}
            onRevoke={(t) =>
              void api(`/admin/service-accounts/${a.id}/tokens/${t.id}`, { method: 'DELETE' }).then(
                () => void load(),
                (err: Error) => setError(err.message),
              )
            }
          />
          {tokenFor === a.id && (
            <CreateTokenForm
              endpoint={`/admin/service-accounts/${a.id}/tokens`}
              allowAdmin={false}
              allowNoExpiry
              onCreated={() => void load()}
              onCancel={() => setTokenFor(null)}
            />
          )}
        </section>
      ))}

      <OAuthApps />
    </main>
  );
}
