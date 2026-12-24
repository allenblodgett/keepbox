'use client';

import { PASSWORD_MIN } from '@keepbox/contracts';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../components/auth-card';
import { api } from '../../../lib/api';

export function SetupForm() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api('/setup', {
        body: {
          displayName: form.get('displayName'),
          email: form.get('email'),
          password: form.get('password'),
          setupToken: form.get('setupToken'),
        },
      });
      router.replace('/');
      router.refresh();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <form className="form" onSubmit={(e) => void onSubmit(e)}>
      <ErrorAlert message={error} />
      <div className="field">
        <label htmlFor="setupToken">Setup token</label>
        <input
          id="setupToken"
          name="setupToken"
          type="text"
          autoComplete="off"
          spellCheck={false}
          required
          maxLength={200}
          aria-describedby="setup-token-hint"
        />
        <span id="setup-token-hint" className="hint">
          Printed in the server’s log when it starts (or the SETUP_TOKEN you configured). It proves
          you run this server.
        </span>
      </div>
      <div className="field">
        <label htmlFor="displayName">Your name</label>
        <input
          id="displayName"
          name="displayName"
          type="text"
          autoComplete="name"
          required
          maxLength={100}
        />
      </div>
      <div className="field">
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" autoComplete="email" required />
      </div>
      <div className="field">
        <label htmlFor="password">Password</label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          minLength={PASSWORD_MIN}
          aria-describedby="password-hint"
        />
        <span id="password-hint" className="hint">
          At least {PASSWORD_MIN} characters. A few unrelated words make a strong, memorable
          password.
        </span>
      </div>
      <button className="button" type="submit" disabled={busy}>
        {busy ? 'Creating account…' : 'Create administrator account'}
      </button>
    </form>
  );
}
