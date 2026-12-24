'use client';

import { useState } from 'react';
import { usePresence, type PresentPerson } from '../lib/realtime';
import { setMyStatus, type Availability, type MyStatus, type Shown } from '../lib/status';
import { Dialog } from './ui';

/** Presence and status (CLOUD-50). */

export const SHOWN_LABEL: Record<Shown, string> = {
  online: 'Online',
  away: 'Away',
  dnd: 'Do not disturb',
  offline: 'Offline',
};

export function StatusDot({ shown, label = true }: { shown: Shown; label?: boolean }) {
  return (
    <span
      className={`status-dot ${shown}`}
      {...(label ? { role: 'img', 'aria-label': SHOWN_LABEL[shown] } : { 'aria-hidden': true })}
    />
  );
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');

const describe = (p: PresentPerson) =>
  `${p.name} (${SHOWN_LABEL[p.shown].toLowerCase()})${p.message ? `: ${p.message}` : ''}`;

/** Who else has this view open right now: small avatars, as in shared docs. */
export function PresenceAvatars({ topic }: { topic: string | null }) {
  const people = usePresence(topic);
  if (people.length === 0) return null;
  const shown = people.slice(0, 4);
  const more = people.length - shown.length;
  const summary =
    people.length === 1
      ? `${people[0]!.name} is here too`
      : `${people.length} others are here: ${people.map((p) => p.name).join(', ')}`;
  return (
    <div className="presence" role="group" aria-label={summary}>
      {shown.map((p) => (
        <span key={p.id} className="presence-avatar" title={describe(p)}>
          {initials(p.name)}
          <StatusDot shown={p.shown} label={false} />
        </span>
      ))}
      {more > 0 && (
        <span className="presence-avatar more" title={people.slice(4).map(describe).join('\n')}>
          +{more}
        </span>
      )}
    </div>
  );
}

const OPTIONS: [Availability, string, string][] = [
  ['auto', 'Online', 'Away is shown automatically when you’re inactive.'],
  ['away', 'Away', ''],
  ['dnd', 'Do not disturb', 'Notification pop-ups are muted. They still collect in the bell.'],
  ['invisible', 'Invisible', 'You appear offline, and aren’t shown as being anywhere.'],
];

const CLEAR: [string, string][] = [
  ['never', 'Don’t clear'],
  ['30m', '30 minutes'],
  ['1h', '1 hour'],
  ['4h', '4 hours'],
  ['today', 'Today'],
  ['week', 'This week'],
];

function clearAtFor(choice: string): string | null {
  const now = new Date();
  switch (choice) {
    case '30m':
      return new Date(now.getTime() + 30 * 60_000).toISOString();
    case '1h':
      return new Date(now.getTime() + 60 * 60_000).toISOString();
    case '4h':
      return new Date(now.getTime() + 4 * 60 * 60_000).toISOString();
    case 'today': {
      const end = new Date(now);
      end.setHours(23, 59, 59, 0);
      return end.toISOString();
    }
    case 'week': {
      const end = new Date(now);
      end.setDate(end.getDate() + ((7 - end.getDay()) % 7));
      end.setHours(23, 59, 59, 0);
      return end.toISOString();
    }
    default:
      return null;
  }
}

/** Set your status and an optional message that clears itself. */
export function StatusDialog({
  status,
  onClose,
}: {
  status: MyStatus | null;
  onClose: () => void;
}) {
  const [availability, setAvailability] = useState<Availability>(status?.availability ?? 'auto');
  const [message, setMessage] = useState(status?.message ?? '');
  const [clear, setClear] = useState(status?.clearAt ? 'keep' : 'never');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (next?: { availability: Availability; message: string; clear: string }) => {
    const v = next ?? { availability, message, clear };
    setBusy(true);
    setError(null);
    try {
      await setMyStatus({
        availability: v.availability,
        message: v.message.trim() || null,
        clearAt: v.clear === 'keep' ? (status?.clearAt ?? null) : clearAtFor(v.clear),
      });
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="Set your status">
      <form
        className="status-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <fieldset className="radio-list">
          <legend className="sr-only">Availability</legend>
          {OPTIONS.map(([value, label, hint]) => (
            <label key={value} className="radio-option">
              <input
                type="radio"
                name="availability"
                value={value}
                checked={availability === value}
                onChange={() => setAvailability(value)}
              />
              <span>
                <strong className="status-option">
                  <StatusDot
                    shown={value === 'auto' ? 'online' : value === 'invisible' ? 'offline' : value}
                    label={false}
                  />
                  {label}
                </strong>
                {hint && <small>{hint}</small>}
              </span>
            </label>
          ))}
        </fieldset>
        <label className="field">
          <span>Message (optional)</span>
          <input
            type="text"
            maxLength={100}
            placeholder="In a meeting, on vacation…"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        </label>
        <label className="field">
          <span>Clear after</span>
          <select className="select" value={clear} onChange={(e) => setClear(e.target.value)}>
            {status?.clearAt && (
              <option value="keep">
                As set (
                {new Date(status.clearAt).toLocaleString(undefined, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                })}
                )
              </option>
            )}
            {CLEAR.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {error && <p className="field-error">{error}</p>}
        <div className="dialog-footer">
          <button
            type="button"
            className="button ghost"
            disabled={busy}
            onClick={() => void save({ availability: 'auto', message: '', clear: 'never' })}
          >
            Clear status
          </button>
          <span className="grow" />
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
