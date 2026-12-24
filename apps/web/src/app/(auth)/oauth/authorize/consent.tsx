'use client';

import { ShieldAlert, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { api } from '../../../../lib/api';

interface Description {
  client: {
    name: string;
    clientUri: string | null;
    registration: 'admin' | 'dynamic';
    redirectHost: string;
  };
  scopes: { name: string; description: string }[];
  resource: 'api' | 'mcp';
  redirectError: string | null;
}

/**
 * The consent screen (CLOUD-56). People see who is asking, where they'll be
 * sent back to, and can untick anything they don't want to allow.
 */
export function Consent({
  params,
  userName,
  email,
}: {
  params: Record<string, string>;
  userName: string;
  email: string;
}) {
  const [d, setD] = useState<Description | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<Description>('/auth/oauth/describe', { body: params }).then(
      (res) => {
        // A request the app got wrong goes back to the app, with the reason.
        if (res.redirectError) window.location.assign(res.redirectError);
        else {
          setD(res);
          setChosen(new Set(res.scopes.map((s) => s.name)));
        }
      },
      (err: Error) => setError(err.message),
    );
  }, [params]);

  const decide = (approve: boolean) => {
    setBusy(true);
    api<{ redirectTo: string }>('/auth/oauth/decide', {
      body: { params, approve, scopes: [...chosen] },
    }).then(
      (res) => window.location.assign(res.redirectTo),
      (err: Error) => {
        setError(err.message);
        setBusy(false);
      },
    );
  };

  if (error) return <ErrorAlert message={error} />;
  if (!d) return <p className="lede">Loading…</p>;
  const trusted = d.client.registration === 'admin';

  return (
    <div className="form consent">
      <div className="client-app">
        <div className="app-avatar" aria-hidden>
          {d.client.name.slice(0, 1).toUpperCase()}
        </div>
        <div>
          <strong>{d.client.name}</strong>
          <span>
            {d.resource === 'mcp'
              ? 'wants to connect an AI assistant to your account'
              : 'wants access to your account'}
          </span>
          <span>
            Signed in as {userName} ({email})
          </span>
        </div>
      </div>

      {trusted ? (
        <p className="consent-note trusted">
          <ShieldCheck size={16} aria-hidden /> Registered by your administrator
        </p>
      ) : (
        <p className="consent-note">
          <ShieldAlert size={16} aria-hidden /> This app registered itself. Only continue if you
          just started connecting it and you trust it.
        </p>
      )}

      <fieldset className="radio-list">
        <legend className="label">It will be able to</legend>
        {d.scopes.map((s) => (
          <label key={s.name} className="checkbox-option">
            <input
              type="checkbox"
              checked={chosen.has(s.name)}
              onChange={(e) =>
                setChosen((prev) => {
                  const next = new Set(prev);
                  if (e.target.checked) next.add(s.name);
                  else next.delete(s.name);
                  return next;
                })
              }
            />
            <span>
              <strong>{s.description}</strong>
              <small>{s.name}</small>
            </span>
          </label>
        ))}
      </fieldset>

      <p className="meta">
        It can never do more than you can yourself. You’ll be sent back to{' '}
        <strong>{d.client.redirectHost}</strong>
        {d.client.clientUri && (
          <>
            {' '}
            (
            <a href={d.client.clientUri} target="_blank" rel="noreferrer noopener">
              about this app
            </a>
            )
          </>
        )}
        . You can disconnect it anytime under Security settings.
      </p>
      <button
        type="button"
        className="button"
        disabled={busy || chosen.size === 0}
        onClick={() => decide(true)}
      >
        Allow
      </button>
      <button
        type="button"
        className="button secondary"
        disabled={busy}
        onClick={() => decide(false)}
      >
        Don’t allow
      </button>
    </div>
  );
}
