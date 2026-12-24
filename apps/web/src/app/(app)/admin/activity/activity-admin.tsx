'use client';

import { Globe, ScrollText, UserRound } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { api } from '../../../../lib/api';

interface AuditEvent {
  id: string;
  at: string;
  action: string;
  actor: { type: 'user' | 'link'; id: string; name: string } | null;
  resourceType: string | null;
  resourceId: string | null;
  resourceName: string | null;
  subjectName: string | null;
  details: Record<string, unknown>;
  ip: string | null;
}

const CATEGORIES = [
  { id: '', label: 'Everything' },
  { id: 'sharing', label: 'Sharing and links' },
  { id: 'people', label: 'People' },
  { id: 'groups', label: 'Groups' },
  { id: 'spaces', label: 'Team spaces' },
  { id: 'storage', label: 'Storage' },
  { id: 'email', label: 'Email' },
] as const;

/** Plain-language verbs for each recorded action. */
const VERBS: Record<string, string> = {
  'share.granted': 'shared',
  'share.revoked': 'stopped sharing',
  'link.created': 'created a public link to',
  'link.revoked': 'turned off a public link to',
  'link.opened': 'opened',
  'link.downloaded': 'downloaded from',
  'link.uploaded': 'uploaded into',
  'user.created': 'added',
  'user.updated': 'changed',
  'user.disabled': 'disabled',
  'user.enabled': 'enabled',
  'user.password_reset': 'reset the password of',
  'user.mfa_reset': 'turned off two-step verification for',
  'user.deleted': 'deleted',
  'group.created': 'created group',
  'group.updated': 'changed group',
  'group.deleted': 'deleted group',
  'group.member.set': 'changed membership of',
  'group.member.removed': 'removed someone from',
  'group.member.left': 'left',
  'space.created': 'created space',
  'space.renamed': 'renamed space',
  'space.deleted': 'deleted space',
  'space.member.set': 'changed members of',
  'space.member.removed': 'removed someone from',
  'space.member.left': 'left',
  'space.limits.updated': 'changed limits of',
  'storage.pool.created': 'added storage pool',
  'storage.pool.updated': 'changed storage pool',
  'storage.pool.deleted': 'removed storage pool',
  'storage.default.changed': 'changed the default storage pool',
  'storage.space.routed': 'changed where new files go for',
  'mail.updated': 'changed email settings',
  'mail.disabled': 'turned email off',
};

/** A short, safe summary of the details worth showing (never secrets; none are recorded). */
function summary(e: AuditEvent): string {
  const d = e.details;
  const parts: string[] = [];
  if (e.subjectName) parts.push(e.subjectName);
  if (typeof d.role === 'string') parts.push(`role: ${d.role}`);
  if (typeof d.from === 'string' && typeof d.to === 'string') parts.push(`${d.from} → ${d.to}`);
  if (d.archive) parts.push(`zip of ${String(d.files)} files`);
  if (typeof d.provider === 'string') parts.push(String(d.provider));
  if (typeof d.pool === 'string' && e.action.startsWith('storage.space'))
    parts.push(`pool: ${d.pool}`);
  if (d.invited) parts.push('invited by email');
  if (d.temporaryPassword) parts.push('temporary password');
  if (typeof d.status === 'string' && e.action === 'user.updated') parts.push(d.status);
  if (d.isAdmin === true && e.action === 'user.updated') parts.push('made administrator');
  if (d.isAdmin === false && e.action === 'user.updated') parts.push('no longer administrator');
  if (typeof d.linksRevoked === 'number' && d.linksRevoked > 0)
    parts.push(`${d.linksRevoked} link(s) turned off`);
  if (d.secretRotated || d.secretChanged) parts.push('key changed');
  return parts.join(' · ');
}

const PAGE = 100;

/** Admin → Activity (CLOUD-42): the append-only audit log, newest first. */
export function ActivityAdmin() {
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [category, setCategory] = useState('');
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchPage = useCallback(
    (before?: string) => {
      const qs = new URLSearchParams({ limit: String(PAGE) });
      if (category) qs.set('category', category);
      if (before) qs.set('before', before);
      return api<AuditEvent[]>(`/admin/audit?${qs.toString()}`);
    },
    [category],
  );

  useEffect(() => {
    setEvents(null);
    fetchPage().then(
      (page) => {
        setEvents(page);
        setMore(page.length === PAGE);
      },
      (err: Error) => setError(err.message),
    );
  }, [fetchPage]);

  return (
    <main className="explorer admin-page">
      <div className="explorer-header">
        <div className="header-row">
          <h1 className="page-title">Audit log</h1>
          <span className="grow" />
          <label htmlFor="category" className="sr-only">
            Show
          </label>
          <select
            id="category"
            className="select"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            {CATEGORIES.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
        <p className="meta" style={{ margin: 0 }}>
          Who shared, changed or opened what. This log can’t be edited or deleted, even by
          administrators.
        </p>
      </div>
      <ErrorAlert message={error} />

      {events === null ? (
        <p className="meta">Loading…</p>
      ) : events.length === 0 ? (
        <div className="empty-state">
          <ScrollText size={48} strokeWidth={1.3} />
          <h2>Nothing yet</h2>
        </div>
      ) : (
        <>
          <ol className="activity-list" aria-label="Activity">
            {events.map((e) => {
              const detail = summary(e);
              return (
                <li key={e.id}>
                  <span className="avatar small" aria-hidden="true">
                    {e.actor?.type === 'link' ? <Globe size={14} /> : <UserRound size={14} />}
                  </span>
                  <span className="grow">
                    <strong>{e.actor?.name ?? 'System'}</strong> {VERBS[e.action] ?? e.action}
                    {e.resourceName && (
                      <>
                        {' '}
                        <strong>{e.resourceName}</strong>
                      </>
                    )}
                    {detail && <small>{detail}</small>}
                  </span>
                  <span className="when meta">
                    <time dateTime={e.at}>
                      {new Date(e.at).toLocaleString(undefined, {
                        dateStyle: 'medium',
                        timeStyle: 'short',
                      })}
                    </time>
                    {e.ip && <small>{e.ip}</small>}
                  </span>
                </li>
              );
            })}
          </ol>
          {more && (
            <div className="actions" style={{ justifyContent: 'center' }}>
              <button
                type="button"
                className="button secondary"
                onClick={() =>
                  void fetchPage(events.at(-1)!.at).then((page) => {
                    setEvents([...events, ...page]);
                    setMore(page.length === PAGE);
                  })
                }
              >
                Show older
              </button>
            </div>
          )}
        </>
      )}
    </main>
  );
}
