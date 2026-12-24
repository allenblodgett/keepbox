'use client';

import { KeyRound, Plus } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { relativeTime } from '../../../../components/comments';
import { OneTimeSecret } from '../../../../components/one-time-secret';
import { useToast } from '../../../../components/ui';
import { api, formText } from '../../../../lib/api';
import { ConfirmDialog } from '../../files/dialogs';

interface Client {
  id: string;
  clientId: string;
  name: string;
  redirectUris: string[];
  confidential: boolean;
  registration: 'admin' | 'dynamic';
  disabled: boolean;
  activeGrants: number;
  lastUsedAt: string | null;
}

/** Administration → Automation → OAuth apps (CLOUD-56). */
export function OAuthApps() {
  const toast = useToast();
  const [clients, setClients] = useState<Client[] | null>(null);
  const [dynamic, setDynamic] = useState<boolean | null>(null);
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<{ clientId: string; clientSecret: string | null } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Client | null>(null);
  const load = useCallback(() => {
    api<Client[]>('/admin/oauth/clients').then(setClients, (err: Error) => setError(err.message));
    api<{ dynamicRegistration: boolean }>('/admin/oauth/settings').then(
      (s) => setDynamic(s.dynamicRegistration),
      () => {},
    );
  }, []);
  useEffect(load, [load]);

  const add = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    api<{ clientId: string; clientSecret: string | null }>('/admin/oauth/clients', {
      body: {
        name: formText(form, 'name'),
        redirectUris: formText(form, 'redirectUris').split(/\s+/).filter(Boolean),
        confidential: form.get('confidential') === 'on',
      },
    }).then(
      (res) => {
        setAdding(false);
        setCreated(res);
        load();
      },
      (err: Error) => setError(err.message),
    );
  };

  const act = (p: Promise<unknown>, message: string) =>
    p.then(
      () => {
        toast.show(message);
        load();
      },
      (err: Error) => setError(err.message),
    );

  return (
    <section className="settings-section" aria-labelledby="oauth-heading">
      <div className="header-row">
        <h2 id="oauth-heading" className="section-title" style={{ margin: 0 }}>
          <KeyRound size={16} /> OAuth apps
        </h2>
        <span className="grow" />
        {!adding && (
          <button type="button" className="button secondary small" onClick={() => setAdding(true)}>
            <Plus size={14} /> Register an app
          </button>
        )}
      </div>
      <p className="meta">
        Apps people connect to their account with “Connect an app”. Each person chooses what an app
        may do. Server details: <a href="/.well-known/oauth-authorization-server">metadata</a>.
      </p>
      <ErrorAlert message={error} />
      {dynamic !== null && (
        <label className="checkbox-option">
          <input
            type="checkbox"
            checked={dynamic}
            onChange={(e) =>
              void act(
                api('/admin/oauth/settings', {
                  method: 'PUT',
                  body: { dynamicRegistration: e.target.checked },
                }),
                e.target.checked
                  ? 'Apps can register themselves'
                  : 'Only registered apps can connect',
              )
            }
          />
          <span>
            <strong>Let apps register themselves</strong>
            <small>
              Needed for AI assistants (MCP clients) like Claude. People still approve each one, and
              it’s marked as self-registered.
            </small>
          </span>
        </label>
      )}

      {created && (
        <div className="form">
          <p className="meta">
            Client ID: <code>{created.clientId}</code>
          </p>
          {created.clientSecret && (
            <OneTimeSecret
              label="Client secret"
              value={created.clientSecret}
              note="Copy it into the app now: it won’t be shown again."
            />
          )}
          <button type="button" className="button secondary small" onClick={() => setCreated(null)}>
            Done
          </button>
        </div>
      )}

      {adding && (
        <form className="form" onSubmit={add} aria-label="New OAuth app">
          <div className="field">
            <label htmlFor="oa-name">Name</label>
            <input id="oa-name" name="name" required maxLength={100} placeholder="Team dashboard" />
          </div>
          <div className="field">
            <label htmlFor="oa-redirects">Redirect addresses (one per line)</label>
            <textarea
              id="oa-redirects"
              name="redirectUris"
              required
              rows={2}
              placeholder="https://dashboard.example.com/oauth/callback"
            />
          </div>
          <label className="checkbox-option">
            <input type="checkbox" name="confidential" defaultChecked />
            <span>
              <strong>Has a server (gets a client secret)</strong>
              <small>Untick for desktop, mobile and browser apps, which can’t keep a secret.</small>
            </span>
          </label>
          <div className="actions">
            <button type="button" className="button secondary" onClick={() => setAdding(false)}>
              Cancel
            </button>
            <button type="submit" className="button">
              Register
            </button>
          </div>
        </form>
      )}

      {clients?.length === 0 && <p className="meta">No apps yet.</p>}
      <ul className="row-list">
        {clients?.map((c) => (
          <li key={c.id} aria-label={c.name}>
            <div>
              <div>
                {c.name}
                <span className="badge">
                  {c.registration === 'admin' ? 'Registered here' : 'Self-registered'}
                </span>
                {c.disabled && <span className="badge">Turned off</span>}
              </div>
              <div className="meta">
                {c.activeGrants} connected · {c.redirectUris.join(', ')}
                {c.lastUsedAt && ` · last used ${relativeTime(c.lastUsedAt)}`}
              </div>
            </div>
            <div className="actions">
              <button
                type="button"
                className="button secondary"
                onClick={() =>
                  void act(
                    api(`/admin/oauth/clients/${c.id}`, {
                      method: 'PATCH',
                      body: { disabled: !c.disabled },
                    }),
                    c.disabled ? `Turned on ${c.name}` : `Turned off ${c.name}`,
                  )
                }
              >
                {c.disabled ? 'Turn on' : 'Turn off'}
              </button>
              <button type="button" className="button danger" onClick={() => setDeleting(c)}>
                Delete
              </button>
            </div>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={deleting !== null}
        title={`Delete “${deleting?.name ?? ''}”?`}
        body={`Everyone who connected it (${deleting?.activeGrants ?? 0}) is disconnected right away, and it can’t connect again unless it’s registered anew. To pause it instead, turn it off.`}
        confirmLabel="Delete app"
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          const c = deleting!;
          setDeleting(null);
          void act(api(`/admin/oauth/clients/${c.id}`, { method: 'DELETE' }), `Deleted ${c.name}`);
        }}
      />
    </section>
  );
}
