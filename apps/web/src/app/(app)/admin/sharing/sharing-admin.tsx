'use client';

import { useCallback, useEffect, useState } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';

type Kind = 'links' | 'shares';
type Scope = 'personal' | 'team';
type Rules = Record<Scope, Record<Kind, boolean>>;

interface Settings extends Rules {
  /** PUBLIC_LINKS_ENABLED: when false, no links work anywhere. */
  linksEnabled: boolean;
  maxDays: number;
}

const SCOPES: { scope: Scope; title: string; intro: string }[] = [
  {
    scope: 'personal',
    title: 'Personal files',
    intro: 'Applies to everyone’s own files and folders. People can’t change this themselves.',
  },
  {
    scope: 'team',
    title: 'Team spaces',
    intro:
      'What team spaces may allow. Each new space starts with both off, and its owners turn on what it needs.',
  },
];

const KINDS: { kind: Kind; label: string; help: Record<Scope, string> }[] = [
  {
    kind: 'shares',
    label: 'Share with people and groups',
    help: {
      personal: 'People can share their files with other people and groups on this installation.',
      team: 'Owners can let editors share with people and groups who aren’t members.',
    },
  },
  {
    kind: 'links',
    label: 'Public links',
    help: {
      personal: 'People can make links to their files that work for anyone, without an account.',
      team: 'Owners can let editors make links that work for anyone, without an account.',
    },
  },
];

/** Admin → Sharing (CLOUD-66): what personal files and team spaces may share. */
export function SharingAdmin() {
  const toast = useToast();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api<Settings>('/admin/sharing').then(setSettings, (err: Error) => setError(err.message));
  }, []);
  useEffect(load, [load]);

  const change = (scope: Scope, kind: Kind, on: boolean) => {
    if (!settings) return;
    const body: Rules = {
      personal: { ...settings.personal },
      team: { ...settings.team },
    };
    body[scope][kind] = on;
    const before = settings;
    setSettings({ ...settings, ...body }); // show the change at once; undone if it fails
    api<Settings>('/admin/sharing', { method: 'PUT', body }).then(
      (s) => {
        setError(null);
        setSettings(s);
        const what = KINDS.find((k) => k.kind === kind)!.label;
        const where = scope === 'personal' ? 'personal files' : 'team spaces';
        toast.show(`${what} ${on ? 'allowed' : 'turned off'} for ${where}`);
      },
      (err: Error) => {
        setSettings(before);
        setError(err.message);
      },
    );
  };

  return (
    <main className="explorer admin-page settings-page">
      <div className="explorer-header">
        <h1 className="page-title">Sharing</h1>
        <p className="meta" style={{ margin: 0 }}>
          Choose how files can be shared beyond the people who own them. Turning something off
          pauses what’s already shared, and turning it back on restores it. Members of a team space
          always see everything in it.
        </p>
      </div>
      <ErrorAlert message={error} />
      {settings === null ? (
        <p className="meta">Loading…</p>
      ) : (
        <>
          {!settings.linksEnabled && (
            <div className="alert" role="status">
              Public links are turned off for the whole installation by its configuration
              (PUBLIC_LINKS_ENABLED), so none work, whatever is chosen below.
            </div>
          )}
          {SCOPES.map(({ scope, title, intro }) => (
            <section
              key={scope}
              className="settings-section"
              aria-labelledby={`sharing-${scope}-heading`}
            >
              <h2 id={`sharing-${scope}-heading`} className="section-title">
                {title}
              </h2>
              <p className="meta">{intro}</p>
              {KINDS.map(({ kind, label, help }) => (
                <label key={kind} className="checkbox-option">
                  <input
                    type="checkbox"
                    checked={settings[scope][kind]}
                    onChange={(e) => change(scope, kind, e.target.checked)}
                  />
                  <span>
                    <strong>{label}</strong>
                    <small>{help[scope]}</small>
                  </span>
                </label>
              ))}
            </section>
          ))}
          {settings.maxDays > 0 && (
            <p className="meta">
              Public links must expire within {settings.maxDays} days (PUBLIC_LINK_MAX_DAYS).
            </p>
          )}
        </>
      )}
    </main>
  );
}
