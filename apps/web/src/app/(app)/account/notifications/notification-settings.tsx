'use client';

import { useEffect, useState } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { useCurrentUser } from '../../../../lib/current-user';

type Type =
  | 'comment.mention'
  | 'share.received'
  | 'comment.reply'
  | 'link.upload'
  | 'quota.warning'
  | 'admin.alert';
interface Prefs {
  emailFrequency: 'off' | 'immediate' | 'daily';
  emailIncludeContent: boolean;
  types: Record<Type, { app: boolean; email: boolean }>;
}

const ROWS: { type: Type; label: string; adminOnly?: boolean }[] = [
  { type: 'comment.mention', label: 'Someone mentions you in a comment' },
  {
    type: 'share.received',
    label: 'Something is shared with you, or you’re added to a team space',
  },
  { type: 'comment.reply', label: 'New comments on things you created or discussed' },
  { type: 'link.upload', label: 'Files are uploaded through your public links' },
  { type: 'quota.warning', label: 'Your storage is almost full' },
  { type: 'admin.alert', label: 'Problems administrators should know about', adminOnly: true },
];

/** Account → Notifications (CLOUD-48): what you're told, where, and how often by email. */
export function NotificationSettings() {
  const me = useCurrentUser();
  const toast = useToast();
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Prefs>('/notifications/preferences').then(setPrefs, (err: Error) => setError(err.message));
  }, []);

  // Every change saves at once (like a phone's settings).
  const save = (next: Prefs) => {
    const before = prefs;
    setPrefs(next);
    api<Prefs>('/notifications/preferences', { method: 'PUT', body: next }).then(
      (saved) => {
        setPrefs(saved);
        toast.show('Saved');
      },
      (err: Error) => {
        setPrefs(before);
        setError(err.message);
      },
    );
  };

  if (error) return <ErrorAlert message={error} />;
  if (!prefs) return <p className="meta">Loading…</p>;
  const emailOff = prefs.emailFrequency === 'off';
  const toggle = (type: Type, where: 'app' | 'email', on: boolean) =>
    save({ ...prefs, types: { ...prefs.types, [type]: { ...prefs.types[type], [where]: on } } });

  return (
    <>
      <section className="section" aria-labelledby="notify-what">
        <h2 id="notify-what">What you’re told about</h2>
        <table className="pref-table">
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">Event</span>
              </th>
              <th scope="col">In the app</th>
              <th scope="col">By email</th>
            </tr>
          </thead>
          <tbody>
            {ROWS.filter((r) => !r.adminOnly || me?.isAdmin).map((r) => (
              <tr key={r.type}>
                <th scope="row">{r.label}</th>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`${r.label}: in the app`}
                    checked={prefs.types[r.type].app}
                    onChange={(e) => toggle(r.type, 'app', e.target.checked)}
                  />
                </td>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`${r.label}: by email`}
                    checked={prefs.types[r.type].email && !emailOff}
                    disabled={emailOff}
                    onChange={(e) => toggle(r.type, 'email', e.target.checked)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="section" aria-labelledby="notify-email">
        <h2 id="notify-email">Email</h2>
        <fieldset className="radio-list">
          <legend className="sr-only">How often to send email</legend>
          {(
            [
              [
                'immediate',
                'As it happens',
                'Bundled: several notifications within a few minutes arrive as one email. Anything you’ve already seen in the app isn’t emailed.',
              ],
              ['daily', 'Once a day', 'One summary of what you haven’t seen yet.'],
              ['off', 'Never', 'Notifications only appear in the app.'],
            ] as const
          ).map(([value, label, hint]) => (
            <label key={value} className="radio-option">
              <input
                type="radio"
                name="frequency"
                value={value}
                checked={prefs.emailFrequency === value}
                onChange={() => save({ ...prefs, emailFrequency: value })}
              />
              <span>
                <strong>{label}</strong>
                <small>{hint}</small>
              </span>
            </label>
          ))}
        </fieldset>
        <label className="checkbox-option">
          <input
            type="checkbox"
            checked={prefs.emailIncludeContent}
            disabled={emailOff}
            onChange={(e) => save({ ...prefs, emailIncludeContent: e.target.checked })}
          />
          <span>
            <strong>Include comment text in emails</strong>
            <small>
              Off by default: email passes through other providers, so messages only say who
              commented where.
            </small>
          </span>
        </label>
      </section>
    </>
  );
}
