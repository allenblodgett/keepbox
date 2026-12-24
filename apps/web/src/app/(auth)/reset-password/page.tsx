'use client';

import { PASSWORD_MIN } from '@keepbox/contracts';
import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { AuthCard, ErrorAlert } from '../../../components/auth-card';
import { api } from '../../../lib/api';

/**
 * The reset token arrives in the URL fragment (`#token=…`), which browsers
 * never send to servers or in Referer headers. It's read here and posted once.
 */
export default function ResetPasswordPage() {
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const t = new URLSearchParams(window.location.hash.slice(1)).get('token');
    setToken(t ?? '');
    // Drop the token from the address bar and history.
    if (t) window.history.replaceState(null, '', window.location.pathname);
  }, []);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (form.get('password') !== form.get('confirm')) {
      setError('The two passwords don’t match.');
      return;
    }
    setBusy(true);
    setError(null);
    api('/auth/password-reset/confirm', { body: { token, newPassword: form.get('password') } })
      .then(() => setDone(true))
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  }

  if (done) {
    return (
      <AuthCard
        title="Password changed"
        lede="You’ve been signed out of every device. Sign in with your new password."
      >
        <Link
          className="button"
          href="/sign-in"
          style={{ display: 'block', textAlign: 'center', textDecoration: 'none' }}
        >
          Sign in
        </Link>
      </AuthCard>
    );
  }

  if (token === '') {
    return (
      <AuthCard
        title="Reset link missing"
        lede="Open the link from your email again, or request a new one from the sign-in page."
      >
        <Link href="/sign-in">Back to sign in</Link>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Choose a new password">
      <form className="form" onSubmit={onSubmit}>
        <ErrorAlert message={error} />
        <div className="field">
          <label htmlFor="password">New password</label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="new-password"
            required
            minLength={PASSWORD_MIN}
          />
          <span className="hint">At least {PASSWORD_MIN} characters.</span>
        </div>
        <div className="field">
          <label htmlFor="confirm">Confirm new password</label>
          <input
            id="confirm"
            name="confirm"
            type="password"
            autoComplete="new-password"
            required
            minLength={PASSWORD_MIN}
          />
        </div>
        <button className="button" type="submit" disabled={busy || token === null}>
          {busy ? 'Saving…' : 'Change password'}
        </button>
      </form>
    </AuthCard>
  );
}
