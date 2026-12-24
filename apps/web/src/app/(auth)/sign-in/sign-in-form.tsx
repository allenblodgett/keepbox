'use client';

import type { AuthResult } from '@keepbox/contracts';
import { KeyRound } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../components/auth-card';
import { api, formText } from '../../../lib/api';
import { safeNext } from '../../../lib/safe-next';

type Step = 'password' | 'mfa' | 'forgot' | 'forgot-sent';

export function SignInForm({
  providers = [],
  directory = false,
  ssoError = null,
  signedOut = false,
  next = null,
}: {
  /** Where to go after signing in (e.g. back to approving an app, CLOUD-39). */
  next?: string | null;
  /** A directory (LDAP / Active Directory) is set up: usernames work too (CLOUD-16). */
  directory?: boolean;
  /** Identity providers to offer (CLOUD-15). */
  providers?: { slug: string; name: string }[];
  ssoError?: string | null;
  signedOut?: boolean;
}) {
  const router = useRouter();
  const [step, setStep] = useState<Step>('password');
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState<string | null>(ssoError);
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

  const done = () => {
    router.replace(safeNext(next, window.location.origin) ?? '/');
    router.refresh();
  };

  function onPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      const result = await api<AuthResult>('/auth/login', {
        body: { email: form.get('email'), password: form.get('password') },
      });
      if (result.status === 'mfa_required') setStep('mfa');
      else done();
    });
  }

  function onMfa(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = formText(new FormData(event.currentTarget), 'code').trim();
    void run(async () => {
      await api<AuthResult>('/auth/mfa/verify', {
        body: useRecovery ? { recoveryCode: value } : { code: value.replace(/\s/g, '') },
      });
      done();
    });
  }

  function onForgot(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      await api('/auth/password-reset/request', { body: { email: form.get('email') } });
      setStep('forgot-sent');
    });
  }

  if (step === 'mfa') {
    return (
      <form className="form" onSubmit={onMfa}>
        <p className="lede">
          {useRecovery
            ? 'Enter one of the recovery codes you saved when you turned on two-step verification.'
            : 'Enter the 6-digit code from your authenticator app.'}
        </p>
        <ErrorAlert message={error} />
        <div className="field">
          <label htmlFor="code">{useRecovery ? 'Recovery code' : 'Verification code'}</label>
          {useRecovery ? (
            <input id="code" name="code" type="text" autoComplete="off" required key="recovery" />
          ) : (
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
              key="totp"
            />
          )}
        </div>
        <button className="button" type="submit" disabled={busy}>
          {busy ? 'Verifying…' : 'Verify'}
        </button>
        <div className="form-footer">
          <button
            type="button"
            className="link-button"
            onClick={() => setUseRecovery(!useRecovery)}
          >
            {useRecovery ? 'Use authenticator app' : 'Use a recovery code'}
          </button>
        </div>
      </form>
    );
  }

  if (step === 'forgot' || step === 'forgot-sent') {
    return step === 'forgot-sent' ? (
      <div className="form">
        <div className="alert success" role="status">
          If an account exists for that email, a reset link is on its way. The link works once and
          expires in 30 minutes.
        </div>
        <button type="button" className="button secondary" onClick={() => setStep('password')}>
          Back to sign in
        </button>
      </div>
    ) : (
      <form className="form" onSubmit={onForgot}>
        <p className="lede">Enter your email and we’ll send you a link to choose a new password.</p>
        <ErrorAlert message={error} />
        <div className="field">
          <label htmlFor="email">Email</label>
          <input id="email" name="email" type="email" autoComplete="email" required autoFocus />
        </div>
        <button className="button" type="submit" disabled={busy}>
          {busy ? 'Sending…' : 'Send reset link'}
        </button>
        <div className="form-footer">
          <button type="button" className="link-button" onClick={() => setStep('password')}>
            Back to sign in
          </button>
        </div>
      </form>
    );
  }

  return (
    <form className="form" onSubmit={onPassword}>
      {signedOut && !error && (
        <div className="alert success" role="status">
          You’re signed out.
        </div>
      )}
      <ErrorAlert message={error} />
      {providers.length > 0 && (
        <>
          <div className="sso-buttons">
            {providers.map((p) => (
              <a
                key={p.slug}
                className="button secondary sso-button"
                href={`/api/v1/auth/sso/${p.slug}/start${next ? `?returnTo=${encodeURIComponent(next)}` : ''}`}
              >
                <KeyRound size={16} aria-hidden /> Continue with {p.name}
              </a>
            ))}
          </div>
          <p className="divider-text">
            <span>or sign in with your password</span>
          </p>
        </>
      )}
      <div className="field">
        <label htmlFor="email">{directory ? 'Email or username' : 'Email'}</label>
        <input
          id="email"
          name="email"
          type={directory ? 'text' : 'email'}
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          required
          autoFocus={providers.length === 0}
        />
      </div>
      <div className="field">
        <label htmlFor="password">Password</label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
        />
      </div>
      <button className="button" type="submit" disabled={busy}>
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
      <div className="form-footer">
        <button type="button" className="link-button" onClick={() => setStep('forgot')}>
          Forgot password?
        </button>
      </div>
    </form>
  );
}
