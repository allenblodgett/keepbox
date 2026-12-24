'use client';

import { SCOPES, type ExtensionContribution, type Scope } from '@keepbox/contracts';
import { Plus, Puzzle } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { useToast } from '../../../../components/ui';
import { api, formText } from '../../../../lib/api';
import { ConfirmDialog } from '../../files/dialogs';

interface Manifest {
  id: string;
  name: string;
  version: string;
  description: string;
  publisher?: { name: string; url?: string };
  scopes: string[];
}
interface Installed {
  id: string;
  manifestUrl: string;
  origin: string;
  version: string;
  enabled: boolean;
  manifest: Manifest;
  contributions: ExtensionContribution[];
}
interface Preview {
  manifest: Manifest;
  origin: string;
  contributions: ExtensionContribution[];
}

const KIND = {
  fileHandler: 'Open with',
  itemAction: 'Menu action',
  sidebarPanel: 'Sidebar panel',
} as const;

/** What an extension declares, for review. */
function Declares({ manifest, origin, contributions }: Preview) {
  return (
    <>
      {manifest.description && <p className="meta">{manifest.description}</p>}
      <p className="meta">
        Runs from <code>{origin}</code>
        {manifest.publisher && ` · by ${manifest.publisher.name}`}
      </p>
      <div className="extension-declares">
        <div>
          <span className="label">Adds</span>
          <ul>
            {contributions.map((c) => (
              <li key={`${c.kind}:${c.id}`}>
                {KIND[c.kind]}: <strong>{c.title}</strong>
                {c.kind === 'fileHandler' && c.extensions.length > 0 && (
                  <span className="meta"> (.{c.extensions.join(', .')})</span>
                )}
              </li>
            ))}
            {contributions.length === 0 && <li className="meta">Nothing in the interface</li>}
          </ul>
        </div>
        <div>
          <span className="label">Asks each person for</span>
          <ul>
            {manifest.scopes.map((s) => (
              <li key={s}>{SCOPES[s as Scope] ?? s}</li>
            ))}
            {manifest.scopes.length === 0 && <li className="meta">Nothing beyond who they are</li>}
          </ul>
        </div>
      </div>
    </>
  );
}

/** Administration → Extensions (CLOUD-55). */
export function ExtensionsAdmin() {
  const toast = useToast();
  const [list, setList] = useState<Installed[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [source, setSource] = useState<{ url: string; allowPrivate: boolean } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [removing, setRemoving] = useState<Installed | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    () =>
      api<Installed[]>('/admin/extensions').then(setList, (err: Error) => setError(err.message)),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const fail = (err: Error) => {
    setError(err.message);
    setBusy(false);
  };
  const review = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const src = { url: formText(form, 'url'), allowPrivate: form.get('allowPrivate') === 'on' };
    setBusy(true);
    setError(null);
    api<Preview>('/admin/extensions/preview', { body: src }).then((p) => {
      setSource(src);
      setPreview(p);
      setBusy(false);
    }, fail);
  };
  const install = () => {
    setBusy(true);
    api('/admin/extensions', { body: source }).then(() => {
      toast.show(`Installed ${preview?.manifest.name ?? 'the extension'}`);
      setAdding(false);
      setPreview(null);
      setBusy(false);
      void load();
    }, fail);
  };
  const act = (p: Promise<unknown>, message: string | ((r: unknown) => string)) =>
    p.then((r) => {
      toast.show(typeof message === 'string' ? message : message(r));
      void load();
    }, fail);

  return (
    <main className="explorer admin-page settings-page">
      <div className="explorer-header">
        <div className="header-row">
          <h1 className="page-title">Extensions</h1>
          <span className="grow" />
          {!adding && (
            <button type="button" className="button" onClick={() => setAdding(true)}>
              <Plus size={16} /> Add an extension
            </button>
          )}
        </div>
        <p className="meta" style={{ margin: 0 }}>
          Extensions add “Open with…” editors, menu actions and sidebar panels to Files. They run
          sandboxed on their own site, and each person approves what they may do the first time they
          use one. Building one is described in <code>docs/extensions.md</code>.
        </p>
      </div>
      <ErrorAlert message={error} />

      {adding && !preview && (
        <form className="settings-section form" onSubmit={review} aria-label="Add an extension">
          <div className="field">
            <label htmlFor="ext-url">Manifest address</label>
            <input
              id="ext-url"
              name="url"
              type="url"
              required
              placeholder="https://extensions.example.com/markdown/manifest.json"
            />
          </div>
          <label className="checkbox-option">
            <input type="checkbox" name="allowPrivate" />
            <span>
              <strong>It’s on my own network</strong>
              <small>
                Allow a private or local address (plain http too), e.g. while developing one.
              </small>
            </span>
          </label>
          <div className="actions">
            <button type="button" className="button secondary" onClick={() => setAdding(false)}>
              Cancel
            </button>
            <button type="submit" className="button" disabled={busy}>
              Review
            </button>
          </div>
        </form>
      )}

      {preview && (
        <section className="settings-section" aria-label={`Install ${preview.manifest.name}`}>
          <h2 className="section-title" style={{ margin: 0 }}>
            <Puzzle size={16} /> {preview.manifest.name}{' '}
            <span className="meta">{preview.manifest.version}</span>
          </h2>
          <Declares {...preview} />
          <div className="actions">
            <button
              type="button"
              className="button secondary"
              onClick={() => {
                setPreview(null);
                setAdding(false);
              }}
            >
              Cancel
            </button>
            <button type="button" className="button" disabled={busy} onClick={install}>
              Install
            </button>
          </div>
        </section>
      )}

      {list?.length === 0 && !adding && (
        <div className="empty-state">
          <Puzzle size={48} strokeWidth={1.2} />
          <h2>No extensions yet</h2>
        </div>
      )}

      {list?.map((e) => (
        <section key={e.id} className="settings-section" aria-label={e.manifest.name}>
          <div className="header-row">
            <h2 className="section-title" style={{ margin: 0 }}>
              <Puzzle size={16} /> {e.manifest.name} <span className="meta">{e.version}</span>
            </h2>
            {!e.enabled && <span className="badge">Turned off</span>}
            <span className="grow" />
            <button
              type="button"
              className="button secondary small"
              onClick={() =>
                void act(
                  api<{ version: string; addedScopes: string[] }>(
                    `/admin/extensions/${e.id}/update`,
                    {
                      method: 'POST',
                    },
                  ),
                  (r) => {
                    const u = r as { version: string; addedScopes: string[] };
                    return u.addedScopes.length
                      ? `Updated to ${u.version}; people will be asked to allow ${u.addedScopes.join(', ')}`
                      : `Up to date (${u.version})`;
                  },
                )
              }
            >
              Update
            </button>
            <button
              type="button"
              className="button secondary small"
              onClick={() =>
                void act(
                  api(`/admin/extensions/${e.id}`, {
                    method: 'PATCH',
                    body: { enabled: !e.enabled },
                  }),
                  e.enabled ? `Turned off ${e.manifest.name}` : `Turned on ${e.manifest.name}`,
                )
              }
            >
              {e.enabled ? 'Turn off' : 'Turn on'}
            </button>
            <button type="button" className="button danger small" onClick={() => setRemoving(e)}>
              Remove
            </button>
          </div>
          <Declares manifest={e.manifest} origin={e.origin} contributions={e.contributions} />
        </section>
      ))}

      <ConfirmDialog
        open={removing !== null}
        title={`Remove “${removing?.manifest.name ?? ''}”?`}
        body="It disappears from everyone’s Files, and everyone’s approval of it ends. Files it created stay. To pause it instead, turn it off."
        confirmLabel="Remove extension"
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          const e = removing!;
          setRemoving(null);
          void act(
            api(`/admin/extensions/${e.id}`, { method: 'DELETE' }),
            `Removed ${e.manifest.name}`,
          );
        }}
      />
    </main>
  );
}
