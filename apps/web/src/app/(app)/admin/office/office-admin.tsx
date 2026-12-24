'use client';

import { CircleAlert, CircleCheck, FileText, RefreshCw } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { ConfirmDialog } from '../../files/dialogs';

interface OfficeSettings {
  configured: boolean;
  serverUrl: string | null;
  discoveryUrl: string | null;
  wopiUrl: string | null;
  source: 'admin' | 'installation' | null;
  newFormat: 'ooxml' | 'odf' | null;
  enabled: boolean;
  formats: number;
  proofKeys: boolean;
  lastCheck: { at: string; ok: boolean; error: string | null } | null;
}

/**
 * Admin → Office (CLOUD-28): the office server documents, spreadsheets and
 * presentations open in. Any WOPI server works: Collabora Online / CODE,
 * ONLYOFFICE Docs or Euro-Office.
 */
export function OfficeAdmin() {
  const toast = useToast();
  const [saved, setSaved] = useState<OfficeSettings | null>(null);
  const [serverUrl, setServerUrl] = useState('');
  const [wopiUrl, setWopiUrl] = useState('');
  const [discoveryUrl, setDiscoveryUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const show = (s: OfficeSettings) => {
    setSaved(s);
    setServerUrl(s.serverUrl ?? '');
    setWopiUrl(s.wopiUrl ?? '');
    setDiscoveryUrl(s.discoveryUrl ?? '');
  };
  useEffect(() => {
    api<OfficeSettings>('/admin/office').then(show, (err: Error) => setError(err.message));
  }, []);

  function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    api<OfficeSettings>('/admin/office', {
      method: 'PUT',
      body: {
        serverUrl: serverUrl.trim(),
        wopiUrl: wopiUrl.trim() || null,
        discoveryUrl: discoveryUrl.trim() || null,
      },
    })
      .then((s) => {
        show(s);
        toast.show(`Connected: ${s.formats} file types open in the editor`);
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  }

  const check = () =>
    api<OfficeSettings>('/admin/office/check', { method: 'POST' }).then(show, (err: Error) =>
      setError(err.message),
    );

  return (
    <main className="explorer admin-page settings-page">
      <div className="explorer-header">
        <h1 className="page-title">Office</h1>
        <p className="meta" style={{ margin: 0 }}>
          Documents, spreadsheets and presentations (Word, Excel, PowerPoint and OpenDocument) open
          and are edited together in an office server: Collabora Online, ONLYOFFICE Docs or
          Euro-Office. Without one, they can still be previewed and downloaded.
        </p>
      </div>
      <ErrorAlert message={error} />

      {saved?.configured && (
        <div className={`status-banner ${saved.lastCheck?.ok ? 'ok' : 'off'}`} role="status">
          {saved.lastCheck?.ok ? <CircleCheck size={18} /> : <CircleAlert size={18} />}
          <span className="grow">
            {saved.lastCheck?.ok
              ? `${saved.source === 'installation' ? 'Using the office server bundled with this installation' : `Connected to ${saved.serverUrl}`}: ${saved.formats} file types.`
              : `Can’t reach ${saved.serverUrl}.`}
            {saved.lastCheck && (
              <small>
                Checked {new Date(saved.lastCheck.at).toLocaleString()}
                {saved.lastCheck.error && `: ${saved.lastCheck.error}`}
                {saved.lastCheck.ok &&
                  (saved.proofKeys
                    ? ' · requests are signed (proof keys)'
                    : ' · the server doesn’t sign requests (no proof keys)')}
              </small>
            )}
          </span>
          <button type="button" className="button ghost" onClick={() => void check()}>
            <RefreshCw size={16} /> Check
          </button>
          <button type="button" className="button ghost" onClick={() => setConfirmOff(true)}>
            Disconnect
          </button>
        </div>
      )}

      {saved?.configured && (
        <fieldset className="settings-section scopes">
          <legend className="section-title">New documents</legend>
          {(
            [
              ['ooxml', 'Microsoft Office formats (.docx, .xlsx, .pptx)'],
              ['odf', 'OpenDocument formats (.odt, .ods, .odp)'],
            ] as const
          ).map(([format, label]) => (
            <label key={format}>
              <input
                type="radio"
                name="new-format"
                checked={saved.newFormat === format}
                onChange={() =>
                  void api<OfficeSettings>('/admin/office/format', {
                    method: 'PUT',
                    body: { format },
                  }).then(
                    (s) => {
                      show(s);
                      toast.show('New documents will use this format');
                    },
                    (err: Error) => setError(err.message),
                  )
                }
              />{' '}
              {label}
            </label>
          ))}
        </fieldset>
      )}

      <form className="settings-section form" onSubmit={save}>
        <div className="field">
          <label htmlFor="office-url">Office server address</label>
          <input
            id="office-url"
            type="url"
            required
            placeholder="https://office.example.com"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
          />
          <p className="meta" style={{ margin: 0 }}>
            As people’s browsers reach it. Keepbox reads its WOPI discovery (/hosting/discovery) to
            check it.
          </p>
        </div>
        <details>
          <summary>Advanced</summary>
          <div className="field" style={{ marginTop: 10 }}>
            <label htmlFor="office-discovery">
              Address Keepbox checks the office server at (optional)
            </label>
            <input
              id="office-discovery"
              type="url"
              placeholder="Same as the office server address"
              value={discoveryUrl}
              onChange={(e) => setDiscoveryUrl(e.target.value)}
            />
            <p className="meta" style={{ margin: 0 }}>
              Only if Keepbox reaches the office server at a different address than browsers do, for
              example http://office:9980 inside Docker Compose.
            </p>
          </div>
          <div className="field" style={{ marginTop: 10 }}>
            <label htmlFor="office-wopi">Keepbox’s address for the office server (optional)</label>
            <input
              id="office-wopi"
              type="url"
              placeholder="Same as Keepbox’s public address"
              value={wopiUrl}
              onChange={(e) => setWopiUrl(e.target.value)}
            />
            <p className="meta" style={{ margin: 0 }}>
              Only if the office server reaches Keepbox at a different address, for example on an
              internal network. The office server must also allow this address (Collabora:
              “aliasgroup”; ONLYOFFICE: its WOPI settings).
            </p>
          </div>
        </details>
        <div className="actions">
          <button type="submit" className="button" disabled={busy}>
            <FileText size={16} /> {busy ? 'Checking…' : saved?.configured ? 'Save' : 'Connect'}
          </button>
        </div>
      </form>
      <ConfirmDialog
        open={confirmOff}
        title="Disconnect the office server?"
        body="Documents stay as they are, but they’ll open as previews only until an office server is connected again."
        confirmLabel="Disconnect"
        onClose={() => setConfirmOff(false)}
        onConfirm={() => {
          setConfirmOff(false);
          void api('/admin/office', { method: 'DELETE' }).then(
            () => api<OfficeSettings>('/admin/office').then(show),
            (err: Error) => setError(err.message),
          );
        }}
      />
    </main>
  );
}
