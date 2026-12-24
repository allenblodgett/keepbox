'use client';

import { MonitorSmartphone } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { api } from '../../../../lib/api';

interface Request {
  clientName: string;
  code: string;
  ip: string | null;
  expiresAt: string;
  /** The app's own URL scheme: going there closes its sign-in window. */
  returnUrl: string | null;
}

/**
 * Approving an app (CLOUD-39). The code check matters: someone could send
 * you a link to approve *their* app. Only approve an app you just started
 * signing in to, showing the same code.
 */
export function ApproveClient({ flow, userName }: { flow: string; userName: string }) {
  const [request, setRequest] = useState<Request | null>(null);
  const [state, setState] = useState<'asking' | 'approved' | 'denied'>('asking');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /**
   * Signs out of Keepbox in this browser only (not at the identity provider) and
   * comes back here after signing in as someone else; the app keeps waiting.
   */
  async function switchAccount() {
    setBusy(true);
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    window.location.assign(`/sign-in?next=${encodeURIComponent(`/login/client?flow=${flow}`)}`);
  }

  useEffect(() => {
    api<Request>(`/auth/client-login/${flow}`).then(setRequest, (err: Error) =>
      setError(err.message),
    );
  }, [flow]);

  const decide = (approve: boolean) => {
    setBusy(true);
    api(`/auth/client-login/${flow}/${approve ? 'approve' : 'deny'}`, { method: 'POST' }).then(
      () => {
        setState(approve ? 'approved' : 'denied');
        if (request?.returnUrl) {
          const back = new URL(request.returnUrl);
          back.searchParams.set('result', approve ? 'approved' : 'denied');
          window.location.assign(back.toString());
        }
      },
      (err: Error) => {
        setError(err.message);
        setBusy(false);
      },
    );
  };

  if (error) return <ErrorAlert message={error} />;
  if (!request) return <p className="lede">Loading…</p>;
  if (state === 'approved')
    return (
      <div className="alert success" role="status">
        <strong>{request.clientName}</strong> is signed in as {userName}. You can close this window
        and go back to the app.
      </div>
    );
  if (state === 'denied')
    return (
      <div className="alert" role="status">
        The app wasn’t allowed to sign in. You can close this window.
      </div>
    );

  return (
    <div className="form client-approval">
      <div className="client-app">
        <MonitorSmartphone size={32} aria-hidden />
        <div>
          <strong>{request.clientName}</strong>
          <span>wants to sign in as {userName}</span>
        </div>
      </div>
      <p className="lede">Check that the app shows this code:</p>
      <p className="client-code" aria-label="Code">
        {request.code}
      </p>
      <p className="meta">
        Only continue if you just started signing in to this app yourself. It will be able to reach
        your files, photos and documents until you sign it out under Security settings.
        {request.ip && ` The request came from ${request.ip}.`}
      </p>
      <button type="button" className="button" disabled={busy} onClick={() => decide(true)}>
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
      <button
        type="button"
        className="button ghost"
        disabled={busy}
        onClick={() => void switchAccount()}
      >
        Not {userName}? Use another account
      </button>
    </div>
  );
}
