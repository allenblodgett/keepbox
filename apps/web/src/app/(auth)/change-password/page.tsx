'use client';

import { PASSWORD_MIN } from '@keepbox/contracts';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { AuthCard, ErrorAlert } from '../../../components/auth-card';
import { api, formText } from '../../../lib/api';

/**
 * Shown after signing in with a temporary password an administrator issued
 * (CLOUD-42). The API refuses everything else until this is done.
 */
export default function ChangePasswordPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (formText(form, 'password') !== formText(form, 'confirm')) {
      setError('The two passwords don’t match.');
      return;
    }
    setBusy(true);
    setError(null);
    api('/auth/password', {
      body: { currentPassword: formText(form, 'current'), newPassword: formText(form, 'password') },
    })
      .then(() => {
        router.replace('/files');
        router.refresh();
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  }

  return (
    <AuthCard
      title="Choose your password"
      lede="You signed in with a temporary password. Pick one only you know to continue."
    >
      <form className="form" onSubmit={onSubmit}>
        <ErrorAlert message={error} />
        <div className="field">
          <label htmlFor="current">Temporary password</label>
          <input
            id="current"
            name="current"
            type="password"
            autoComplete="current-password"
            required
          />
        </div>
        <div className="field">
          <label htmlFor="password">New password</label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={PASSWORD_MIN}
            required
          />
          <p className="hint">
            At least {PASSWORD_MIN} characters. A few unrelated words work well.
          </p>
        </div>
        <div className="field">
          <label htmlFor="confirm">Confirm new password</label>
          <input id="confirm" name="confirm" type="password" autoComplete="new-password" required />
        </div>
        <button type="submit" className="button" disabled={busy}>
          {busy ? 'Saving…' : 'Save and continue'}
        </button>
        <button
          type="button"
          className="button ghost"
          onClick={() =>
            void api('/auth/logout', { method: 'POST' }).finally(() => router.replace('/sign-in'))
          }
        >
          Sign out
        </button>
      </form>
    </AuthCard>
  );
}
