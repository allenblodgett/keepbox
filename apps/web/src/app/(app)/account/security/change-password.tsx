'use client';

import { PASSWORD_MIN } from '@keepbox/contracts';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { api } from '../../../../lib/api';

export function ChangePassword() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formEl = event.currentTarget;
    const form = new FormData(formEl);
    if (form.get('newPassword') !== form.get('confirm')) {
      setError('The new passwords don’t match.');
      return;
    }
    setBusy(true);
    setError(null);
    setSaved(false);
    api('/auth/password', {
      body: { currentPassword: form.get('currentPassword'), newPassword: form.get('newPassword') },
    })
      .then(() => {
        formEl.reset();
        setSaved(true);
        router.refresh();
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  }

  return (
    <section className="section" aria-labelledby="password-heading">
      <h2 id="password-heading">Password</h2>
      <p>Changing your password signs you out everywhere else.</p>
      <form className="form" onSubmit={onSubmit}>
        <ErrorAlert message={error} />
        {saved && (
          <div className="alert success" role="status">
            Password changed. Your other devices have been signed out.
          </div>
        )}
        <div className="field">
          <label htmlFor="currentPassword">Current password</label>
          <input
            id="currentPassword"
            name="currentPassword"
            type="password"
            autoComplete="current-password"
            required
          />
        </div>
        <div className="field">
          <label htmlFor="newPassword">New password</label>
          <input
            id="newPassword"
            name="newPassword"
            type="password"
            autoComplete="new-password"
            required
            minLength={PASSWORD_MIN}
          />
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
        <div className="actions">
          <button className="button" type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Change password'}
          </button>
        </div>
      </form>
    </section>
  );
}
