'use client';

import { useCallback, useEffect, useState } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { api } from '../../../../lib/api';

interface SessionInfo {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  userAgent: string | null;
  ip: string | null;
  current: boolean;
  /** Desktop and mobile apps that signed in through the browser (CLOUD-39). */
  kind?: 'browser' | 'app';
  clientName?: string | null;
}

/** A readable device name from a User-Agent string; good enough to recognise your own devices. */
function describeDevice(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'App';
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} on ${os}` : browser;
}

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function SessionList() {
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api<SessionInfo[]>('/auth/sessions')
      .then(setSessions)
      .catch((err: Error) => setError(err.message));
  }, []);
  useEffect(load, [load]);

  const revoke = (id: string) =>
    api(`/auth/sessions/${id}`, { method: 'DELETE' })
      .then(load)
      .catch((err: Error) => setError(err.message));
  const revokeOthers = () =>
    api('/auth/sessions/revoke-others', { method: 'POST' })
      .then(load)
      .catch((err: Error) => setError(err.message));

  const others = sessions?.filter((s) => !s.current).length ?? 0;

  return (
    <section className="section" aria-labelledby="sessions-heading">
      <h2 id="sessions-heading">Where you’re signed in</h2>
      <p>Sign out of any device you don’t recognise.</p>
      <ErrorAlert message={error} />
      {sessions === null ? (
        <p className="meta">Loading…</p>
      ) : (
        <ul className="row-list">
          {sessions.map((s) => (
            <li key={s.id}>
              <div>
                <div>
                  {s.kind === 'app' ? (s.clientName ?? 'An app') : describeDevice(s.userAgent)}
                  {s.kind === 'app' && <span className="badge">App</span>}
                  {s.current && <span className="badge">This device</span>}
                </div>
                <div className="meta">
                  Last active {when(s.lastSeenAt)}
                  {s.ip ? ` · ${s.ip}` : ''}
                </div>
              </div>
              {!s.current && (
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => void revoke(s.id)}
                >
                  Sign out
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {others > 0 && (
        <div className="actions" style={{ marginTop: 12 }}>
          <button type="button" className="button danger" onClick={() => void revokeOthers()}>
            Sign out of all other devices
          </button>
        </div>
      )}
    </section>
  );
}
