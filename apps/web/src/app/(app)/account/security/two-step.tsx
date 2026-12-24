'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { api, formText } from '../../../../lib/api';

type State =
  | { kind: 'idle' }
  | { kind: 'enrolling'; secret: string; uri: string }
  | { kind: 'codes'; codes: string[] }
  | { kind: 'disabling' };

/** Groups a base32 secret into blocks of four for easier manual entry. */
const grouped = (secret: string) => secret.match(/.{1,4}/g)?.join(' ') ?? secret;

export function TwoStep({ enabled }: { enabled: boolean }) {
  const router = useRouter();
  const [state, setState] = useState<State>({ kind: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const start = () =>
    run(async () => {
      const enrollment = await api<{ secret: string; uri: string }>('/auth/mfa/totp', {
        method: 'POST',
      });
      setState({ kind: 'enrolling', ...enrollment });
    });

  function activate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = formText(new FormData(event.currentTarget), 'code').replace(/\s/g, '');
    void run(async () => {
      const result = await api<{ recoveryCodes: string[] }>('/auth/mfa/totp/activate', {
        body: { code },
      });
      setState({ kind: 'codes', codes: result.recoveryCodes });
    });
  }

  function disable(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const password = new FormData(event.currentTarget).get('password');
    void run(async () => {
      await api('/auth/mfa', { method: 'DELETE', body: { password } });
      setState({ kind: 'idle' });
      router.refresh();
    });
  }

  return (
    <section className="section" aria-labelledby="mfa-heading">
      <h2 id="mfa-heading">
        Two-step verification
        {enabled && state.kind !== 'codes' && <span className="badge">On</span>}
      </h2>
      <p>Ask for a code from an authenticator app whenever you sign in with your password.</p>
      <ErrorAlert message={error} />

      {state.kind === 'codes' && (
        <div>
          <div className="alert success" role="status">
            Two-step verification is on. Save these recovery codes somewhere safe. Each one works
            once if you lose your phone, and they won’t be shown again.
          </div>
          <div className="codes" aria-label="Recovery codes">
            {state.codes.map((c) => (
              <span key={c}>{c}</span>
            ))}
          </div>
          <div className="actions">
            <button
              type="button"
              className="button secondary"
              onClick={() => void navigator.clipboard.writeText(state.codes.join('\n'))}
            >
              Copy codes
            </button>
            <button
              type="button"
              className="button"
              onClick={() => {
                setState({ kind: 'idle' });
                router.refresh();
              }}
            >
              I’ve saved them
            </button>
          </div>
        </div>
      )}

      {state.kind === 'enrolling' && (
        <form className="form" onSubmit={activate}>
          <div className="field">
            <span>
              1. In your authenticator app, add an account by{' '}
              <a href={state.uri}>opening this setup link</a> or entering this key:
            </span>
            <div className="secret">{grouped(state.secret)}</div>
          </div>
          <div className="field">
            <label htmlFor="code">2. Enter the 6-digit code it shows</label>
            <input
              id="code"
              name="code"
              type="text"
              className="code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\d{6}"
              maxLength={6}
              required
              autoFocus
            />
          </div>
          <div className="actions">
            <button className="button" type="submit" disabled={busy}>
              {busy ? 'Checking…' : 'Turn on'}
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() => setState({ kind: 'idle' })}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {state.kind === 'disabling' && (
        <form className="form" onSubmit={disable}>
          <div className="field">
            <label htmlFor="mfa-password">
              Confirm your password to turn off two-step verification
            </label>
            <input
              id="mfa-password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              autoFocus
            />
          </div>
          <div className="actions">
            <button className="button danger" type="submit" disabled={busy}>
              Turn off
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() => setState({ kind: 'idle' })}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {state.kind === 'idle' && (
        <div className="actions">
          {enabled ? (
            <button
              type="button"
              className="button danger"
              onClick={() => setState({ kind: 'disabling' })}
            >
              Turn off
            </button>
          ) : (
            <button type="button" className="button" disabled={busy} onClick={() => void start()}>
              Set up authenticator app
            </button>
          )}
        </div>
      )}
    </section>
  );
}
