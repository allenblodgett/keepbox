'use client';

import { CircleAlert, CircleCheck, Download, LoaderCircle, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { ConfirmDialog } from '../../files/dialogs';

interface UpdateStatus {
  supported: boolean;
  current: string | null;
  latest: string | null;
  latestPublished: string | null;
  available: boolean;
  checkedAt: string | null;
  state: 'idle' | 'checking' | 'updating' | 'failed';
  message: string | null;
  pending: 'now' | 'check' | null;
  auto: boolean;
  log: string | null;
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : null);

/**
 * Admin → Updates: what's installed, what's out, and an Update button. The
 * Linux installer's updater (root) does the work; this page leaves it requests
 * and reads what it reports.
 */
export function UpdatesAdmin() {
  const toast = useToast();
  const [s, setS] = useState<UpdateStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [showLog, setShowLog] = useState(false);

  const load = useCallback(
    () =>
      api<UpdateStatus>('/admin/updates').then(
        (next) => {
          setS(next);
          setError(null);
        },
        // While the update restarts Keepbox, the API is away for a moment.
        (err: Error) => setError(err.message),
      ),
    [],
  );
  useEffect(() => void load(), [load]);

  const working = !!s && (s.pending !== null || s.state === 'checking' || s.state === 'updating');
  // Poll while the updater is busy; Keepbox restarts near the end of an update.
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [working, load]);

  const post = (path: string) =>
    api<UpdateStatus>(path, { method: 'POST' }).then(setS, (err: Error) => setError(err.message));

  const setAuto = (enabled: boolean) =>
    api<UpdateStatus>('/admin/updates/auto', { method: 'PUT', body: { enabled } }).then(
      (next) => {
        setS(next);
        toast.show(
          enabled ? 'New releases will install by themselves' : 'New releases will wait for you',
        );
      },
      (err: Error) => setError(err.message),
    );

  return (
    <main className="explorer admin-page settings-page">
      <div className="explorer-header">
        <h1 className="page-title">Updates</h1>
        <p className="meta" style={{ margin: 0 }}>
          New releases of Keepbox come from keepbox.cloud and are checked against their signature
          before anything is installed. Updating takes a few minutes; people may be signed out
          briefly while Keepbox restarts. If the new release doesn’t start, Keepbox goes back to
          this one by itself.
        </p>
      </div>
      <ErrorAlert message={error} />

      {s && !s.supported && (
        <div className="status-banner off" role="status">
          <CircleAlert size={18} />
          <span className="grow">
            This server wasn’t installed with the Keepbox installer, so it can’t update itself.
            <small>
              Running Keepbox {s.current ?? 'from source'}. With Docker Compose: docker compose pull
              && docker compose up -d
            </small>
          </span>
        </div>
      )}

      {s?.supported && (
        <>
          <div
            className={`status-banner ${s.state === 'failed' ? 'failed' : s.available ? 'off' : 'ok'}`}
            role="status"
          >
            {working ? (
              <LoaderCircle size={18} className="spin" />
            ) : s.available || s.state === 'failed' ? (
              <CircleAlert size={18} />
            ) : (
              <CircleCheck size={18} />
            )}
            <span className="grow">
              {s.pending === 'now' || s.state === 'updating'
                ? `Updating to ${s.latest ?? 'the latest release'}…`
                : s.pending === 'check' || s.state === 'checking'
                  ? 'Checking for updates…'
                  : s.state === 'failed'
                    ? (s.message ?? 'The last update failed')
                    : s.available
                      ? `Keepbox ${s.latest} is available`
                      : 'Keepbox is up to date'}
              <small>
                Installed: {s.current ?? 'unknown'}
                {s.latest && ` · Latest: ${s.latest}`}
                {s.latestPublished && ` (released ${when(s.latestPublished)})`}
                {s.checkedAt && ` · Checked ${when(s.checkedAt)}`}
              </small>
            </span>
            <button
              type="button"
              className="button ghost"
              disabled={working}
              onClick={() => void post('/admin/updates/check')}
            >
              <RefreshCw size={16} /> Check now
            </button>
            {s.available && (
              <button
                type="button"
                className="button"
                disabled={working}
                onClick={() => setConfirm(true)}
              >
                <Download size={16} /> Update now
              </button>
            )}
          </div>

          <fieldset className="settings-section scopes">
            <legend className="section-title">Automatic updates</legend>
            <label>
              <input
                type="checkbox"
                checked={s.auto}
                onChange={(e) => void setAuto(e.target.checked)}
              />{' '}
              Install new releases by themselves
            </label>
            <p className="meta">
              Keepbox looks for a new release once a day either way. That check is one request to
              keepbox.cloud and sends nothing about this server. To stop it, run{' '}
              <code>systemctl disable --now keepbox-update-check.timer</code> on the server.
            </p>
          </fieldset>

          {s.log && (
            <fieldset className="settings-section">
              <legend className="section-title">Last update</legend>
              <button type="button" className="button ghost" onClick={() => setShowLog(!showLog)}>
                {showLog ? 'Hide the log' : 'Show the log'}
              </button>
              {showLog && <pre className="update-log">{s.log}</pre>}
            </fieldset>
          )}
        </>
      )}

      <ConfirmDialog
        open={confirm}
        title={`Update to Keepbox ${s?.latest ?? ''}?`}
        body="It takes a few minutes. Keepbox restarts near the end, so people may be disconnected for a moment."
        danger={false}
        confirmLabel="Update now"
        onClose={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false);
          void post('/admin/updates/install');
        }}
      />
    </main>
  );
}
