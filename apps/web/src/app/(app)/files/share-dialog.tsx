'use client';

import { Check, Copy, Globe, Link2, Lock, Trash2, UsersRound } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { PrincipalPicker, type Principal } from '../../../components/principal-picker';
import { ErrorAlert } from '../../../components/auth-card';
import { Dialog, useToast } from '../../../components/ui';
import { api } from '../../../lib/api';
import { useStatuses } from '../../../lib/status';
import { StatusDot } from '../../../components/presence';
import type { FileNode } from './types';

interface AccessEntry {
  source: 'space' | 'grant';
  grantId: string | null;
  principalType: 'user' | 'group' | 'link';
  principalId: string;
  name: string;
  role: 'viewer' | 'commenter' | 'editor' | 'owner';
  expiresAt: string | null;
  /** Paused by the space's sharing rules: gives no access until sharing is on again. */
  suspended: boolean;
}

interface Policy {
  linksEnabled: boolean;
  linksReason: string | null;
  sharesEnabled: boolean;
  sharesReason: string | null;
  maxDays: number;
  defaultDays: number;
}

interface ShareLink {
  id: string;
  scope: 'view' | 'upload' | 'edit';
  label: string | null;
  hasPassword: boolean;
  expiresAt: string | null;
  createdAt: string;
  accessCount: number;
}

/** What's being shared: a file or folder, or a Photos album (CLOUD-26). */
export interface ShareTarget {
  type: 'files.node' | 'media.album';
  id: string;
  name: string;
  kind: 'file' | 'folder' | 'album';
}

const ROLE_LABEL: Record<AccessEntry['role'], string> = {
  viewer: 'Can view',
  commenter: 'Can comment',
  editor: 'Can edit',
  owner: 'Owner',
};

const SCOPE_LABEL: Record<ShareLink['scope'], string> = {
  view: 'Anyone with the link can view and download',
  upload: 'Anyone with the link can upload, but not see what’s there',
  edit: 'Anyone with the link can view, download and upload',
};

const dateInput = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });

/** Share with people and groups, and manage public links (CLOUD-21, CLOUD-26). */
export function ShareDialog({
  node,
  target: given,
  onClose,
}: {
  node?: FileNode;
  target?: ShareTarget;
  onClose: () => void;
}) {
  const target: ShareTarget = given ?? {
    type: 'files.node',
    id: node!.id,
    name: node!.name,
    kind: node!.kind,
  };
  const linkQuery = target.type === 'media.album' ? `albumId=${target.id}` : `nodeId=${target.id}`;
  const toast = useToast();
  const [access, setAccess] = useState<AccessEntry[] | null>(null);
  const [canManage, setCanManage] = useState(true);
  const [links, setLinks] = useState<ShareLink[]>([]);
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [picked, setPicked] = useState<Principal | null>(null);
  const [role, setRole] = useState<'viewer' | 'editor'>('viewer');

  const [creating, setCreating] = useState(false);
  const [scope, setScope] = useState<ShareLink['scope']>('view');
  const [expires, setExpires] = useState('');
  const [password, setPassword] = useState('');
  const [fresh, setFresh] = useState<{ id: string; url: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      setAccess(await api<AccessEntry[]>(`/access/${target.type}/${target.id}`));
      setLinks(await api<ShareLink[]>(`/sharing/links?${linkQuery}`));
    } catch (err) {
      setCanManage(false);
      setAccess([]);
      setError((err as Error).message);
    }
  }, [target.type, target.id, linkQuery]);

  useEffect(() => {
    void load();
    api<Policy>(`/sharing/policy?${linkQuery}`)
      .then((p) => {
        setPolicy(p);
        setExpires(dateInput(p.defaultDays));
      })
      .catch(() => {});
  }, [load, linkQuery]);

  const have = useMemo(() => new Set(access?.map((a) => a.principalId)), [access]);

  function share(e: FormEvent) {
    e.preventDefault();
    if (!picked) return;
    api(`/access/${target.type}/${target.id}`, {
      body: { principalType: picked.type, principalId: picked.id, role },
    })
      .then(() => {
        toast.show(`Shared with ${picked.name}`);
        setPicked(null);
        return load();
      })
      .catch((err: Error) => setError(err.message));
  }

  function createLink(e: FormEvent) {
    e.preventDefault();
    setError(null);
    api<{ link: ShareLink; url: string }>('/sharing/links', {
      body: {
        ...(target.type === 'media.album' ? { albumId: target.id } : { nodeId: target.id }),
        scope,
        expiresAt: expires ? new Date(`${expires}T23:59:59`).toISOString() : null,
        password: password || null,
      },
    })
      .then((r) => {
        setFresh({ id: r.link.id, url: r.url });
        setCreating(false);
        setPassword('');
        void navigator.clipboard?.writeText(r.url).then(
          () => setCopied(true),
          () => {},
        );
        return load();
      })
      .catch((err: Error) => setError(err.message));
  }

  const people = access?.filter((a) => a.principalType !== 'link') ?? [];
  const statuses = useStatuses(
    people.filter((a) => a.principalType === 'user').map((a) => a.principalId),
  );
  const isFolder = target.kind === 'folder';
  const linksOff = policy !== null && !policy.linksEnabled;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={`Share “${target.name}”`} wide>
      <ErrorAlert message={error} />

      {canManage && policy && !policy.sharesEnabled && (
        <p className="meta">{policy.sharesReason}</p>
      )}
      {canManage && policy?.sharesEnabled !== false && (
        <form className="share-add" onSubmit={share}>
          <PrincipalPicker
            kinds={['user', 'group']}
            exclude={have}
            picked={picked}
            onPick={setPicked}
            label="Add people or groups"
            placeholder="Add people or groups"
          />
          <label htmlFor="share-role" className="sr-only">
            Permission
          </label>
          <select
            id="share-role"
            className="select"
            value={role}
            onChange={(e) => setRole(e.target.value as 'viewer' | 'editor')}
          >
            <option value="viewer">Can view</option>
            <option value="editor">Can edit</option>
          </select>
          <button type="submit" className="button" disabled={!picked}>
            Share
          </button>
        </form>
      )}

      <h3 className="share-heading">People with access</h3>
      {access === null ? (
        <p className="meta">Loading…</p>
      ) : !canManage ? (
        <p className="meta">Only people who can edit this can see who has access.</p>
      ) : (
        <ul className="share-list">
          {people.map((a) => (
            <li key={`${a.source}-${a.principalId}`}>
              <span className="avatar small" aria-hidden="true">
                {a.principalType === 'group' ? (
                  <UsersRound size={14} />
                ) : (
                  a.name.slice(0, 1).toUpperCase()
                )}
                {a.principalType === 'user' && statuses.get(a.principalId) && (
                  <StatusDot shown={statuses.get(a.principalId)!.shown} label={false} />
                )}
              </span>
              <span className="grow">
                {a.name}
                <small>
                  {a.suspended
                    ? 'Paused while sharing is turned off'
                    : a.source === 'space'
                      ? 'Through the space'
                      : a.expiresAt
                        ? `Until ${shortDate(a.expiresAt)}`
                        : 'Shared directly'}
                </small>
              </span>
              <span className="meta">{ROLE_LABEL[a.role]}</span>
              {a.grantId && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Remove ${a.name}`}
                  onClick={() =>
                    void api(`/access/grants/${a.grantId}`, { method: 'DELETE' })
                      .then(load)
                      .catch((err: Error) => setError(err.message))
                  }
                >
                  <Trash2 size={16} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {canManage && (
        <>
          <h3 className="share-heading">Public links</h3>
          {linksOff && (
            <p className="meta">
              {policy.linksReason}
              {links.length > 0 &&
                ' The links below are paused until public links are turned on again.'}
            </p>
          )}
          <>
            {fresh && (
              <div className="link-created" role="status">
                <Globe size={18} />
                <input
                  type="text"
                  readOnly
                  value={fresh.url}
                  aria-label="New link"
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button
                  type="button"
                  className="button secondary"
                  onClick={() =>
                    void navigator.clipboard.writeText(fresh.url).then(() => setCopied(true))
                  }
                >
                  {copied ? <Check size={16} /> : <Copy size={16} />} {copied ? 'Copied' : 'Copy'}
                </button>
                <p className="meta" style={{ gridColumn: '1 / -1', margin: 0 }}>
                  Copy it now. For security, Keepbox stores only a fingerprint of the link and can’t
                  show it again.
                </p>
              </div>
            )}
            <ul className="share-list">
              {links.map((l) => (
                <li key={l.id}>
                  <span className="avatar small" aria-hidden="true">
                    <Link2 size={14} />
                  </span>
                  <span className="grow">
                    {SCOPE_LABEL[l.scope]}
                    <small>
                      {l.hasPassword && (
                        <>
                          <Lock size={11} /> Password ·{' '}
                        </>
                      )}
                      {linksOff && 'Paused · '}
                      {l.expiresAt ? `Expires ${shortDate(l.expiresAt)}` : 'No expiry'} · opened{' '}
                      {l.accessCount}×
                    </small>
                  </span>
                  <button
                    type="button"
                    className="button danger"
                    onClick={() =>
                      void api(`/sharing/links/${l.id}`, { method: 'DELETE' })
                        .then(() => {
                          if (fresh?.id === l.id) setFresh(null);
                          toast.show('Link turned off');
                          return load();
                        })
                        .catch((err: Error) => setError(err.message))
                    }
                  >
                    Turn off
                  </button>
                </li>
              ))}
            </ul>
            {linksOff ? null : creating ? (
              <form className="form link-form" onSubmit={createLink}>
                <fieldset className="scopes">
                  <legend className="sr-only">What can people do with the link?</legend>
                  <label>
                    <input
                      type="radio"
                      name="scope"
                      checked={scope === 'view'}
                      onChange={() => setScope('view')}
                    />{' '}
                    View and download
                  </label>
                  {isFolder && (
                    <>
                      <label>
                        <input
                          type="radio"
                          name="scope"
                          checked={scope === 'upload'}
                          onChange={() => setScope('upload')}
                        />{' '}
                        Upload only (file drop)
                      </label>
                      <label>
                        <input
                          type="radio"
                          name="scope"
                          checked={scope === 'edit'}
                          onChange={() => setScope('edit')}
                        />{' '}
                        View, download and upload
                      </label>
                    </>
                  )}
                </fieldset>
                {scope === 'edit' && (
                  <div className="alert error" role="alert">
                    Anyone who gets this link can add files to “{target.name}”. Share it only with
                    people you trust.
                  </div>
                )}
                <div className="link-options">
                  <div className="field">
                    <label htmlFor="link-expiry">Expires</label>
                    <input
                      id="link-expiry"
                      type="date"
                      value={expires}
                      min={dateInput(1)}
                      {...(policy &&
                        policy.maxDays > 0 && { max: dateInput(policy.maxDays), required: true })}
                      onChange={(e) => setExpires(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="link-password">Password (optional)</label>
                    <input
                      id="link-password"
                      type="text"
                      autoComplete="off"
                      minLength={8}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </div>
                </div>
                <div className="actions">
                  <button type="submit" className="button">
                    Create link
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => setCreating(false)}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            ) : (
              <button type="button" className="button secondary" onClick={() => setCreating(true)}>
                <Link2 size={16} /> Create public link
              </button>
            )}
          </>
        </>
      )}
    </Dialog>
  );
}
