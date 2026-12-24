'use client';

import { SCOPES, SCOPE_NAMES, type Scope } from '@keepbox/contracts';
import { KeyRound, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, formText } from '../lib/api';
import { ErrorAlert } from './auth-card';
import { OneTimeSecret } from './one-time-secret';

export interface TokenInfo {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });

/** A list of access tokens with revoke buttons (CLOUD-52). */
export function TokenList({
  tokens,
  onRevoke,
}: {
  tokens: TokenInfo[];
  onRevoke: (t: TokenInfo) => void;
}) {
  if (tokens.length === 0) return <p className="meta">No access tokens.</p>;
  return (
    <ul className="share-list token-list">
      {tokens.map((t) => (
        <li key={t.id}>
          <span className="avatar small" aria-hidden="true">
            <KeyRound size={14} />
          </span>
          <span className="grow">
            {t.name}
            <small>
              {t.scopes.join(', ')} ·{' '}
              {t.lastUsedAt ? `last used ${date(t.lastUsedAt)}` : 'never used'} ·{' '}
              {t.expiresAt ? `expires ${date(t.expiresAt)}` : 'no expiry'}
            </small>
          </span>
          <button type="button" className="button ghost small" onClick={() => onRevoke(t)}>
            Revoke
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Name, scopes and lifetime for a new token; shows the token once when made. */
export function CreateTokenForm({
  endpoint,
  allowAdmin,
  allowNoExpiry,
  onCreated,
  onCancel,
}: {
  endpoint: string;
  allowAdmin: boolean;
  allowNoExpiry: boolean;
  onCreated: () => void;
  onCancel: () => void;
}) {
  const [scopes, setScopes] = useState<Set<Scope>>(new Set(['files:read']));
  const [created, setCreated] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const days = formText(form, 'expires');
    setBusy(true);
    setError(null);
    api<{ token: string }>(endpoint, {
      body: {
        name: form.get('name'),
        scopes: [...scopes],
        expiresInDays: days === 'never' ? null : Number(days),
      },
    })
      .then((r) => {
        setCreated(r.token);
        onCreated();
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  };

  if (created)
    return (
      <div className="form">
        <OneTimeSecret
          label="Access token"
          value={created}
          note="Copy it now: it won’t be shown again. Send it as “Authorization: Bearer …”."
        />
        <div className="actions">
          <button type="button" className="button" onClick={onCancel}>
            Done
          </button>
        </div>
      </div>
    );

  return (
    <form className="form token-form" onSubmit={submit} aria-label="New access token">
      <ErrorAlert message={error} />
      <div className="field">
        <label htmlFor="token-name">Name</label>
        <input
          id="token-name"
          name="name"
          required
          maxLength={100}
          placeholder="Backup script on the NAS"
        />
      </div>
      <fieldset className="radio-list">
        <legend className="label">What it may do</legend>
        {SCOPE_NAMES.filter((s) => s !== 'admin' || allowAdmin).map((s) => (
          <label key={s} className="checkbox-option">
            <input
              type="checkbox"
              checked={scopes.has(s)}
              onChange={(e) =>
                setScopes((prev) => {
                  const next = new Set(prev);
                  if (e.target.checked) next.add(s);
                  else next.delete(s);
                  return next;
                })
              }
            />
            <span>
              <strong>{s}</strong>
              <small>{SCOPES[s]}</small>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="field">
        <label htmlFor="token-expires">Expires after</label>
        <select id="token-expires" name="expires" className="select" defaultValue="90">
          <option value="7">7 days</option>
          <option value="30">30 days</option>
          <option value="90">90 days</option>
          <option value="366">1 year</option>
          {allowNoExpiry && <option value="never">Never</option>}
        </select>
      </div>
      <div className="actions">
        <button type="button" className="button secondary" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="button" disabled={busy || scopes.size === 0}>
          <Plus size={16} /> Create token
        </button>
      </div>
    </form>
  );
}
