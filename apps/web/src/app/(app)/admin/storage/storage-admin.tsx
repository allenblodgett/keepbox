'use client';

import {
  CircleAlert,
  CircleCheck,
  Database,
  EllipsisVertical,
  HardDrive,
  Pause,
  Pencil,
  Play,
  Plus,
  Search,
  Star,
  Trash2,
  UserRound,
  UsersRound,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { Dialog, DropdownMenuButton, useToast, type MenuEntry } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { ConfirmDialog, NameDialog } from '../../files/dialogs';
import { formatSize } from '../../files/format';
import { PoolDialog, ProbeSteps } from './pool-dialog';
import { providerLabel, type Pool, type Preset, type ProbeStep, type SpaceRow } from './types';

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

type DialogState =
  | { kind: 'none' }
  | { kind: 'add' }
  | { kind: 'edit'; pool: Pool }
  | { kind: 'remove'; pool: Pool }
  | { kind: 'rename'; pool: Pool }
  | { kind: 'check'; pool: Pool; steps: ProbeStep[] | null };

/** Admin → Storage (CLOUD-38): pools, the default, and where each space's new files go. */
export function StorageAdmin() {
  const toast = useToast();
  const [pools, setPools] = useState<Pool[] | null>(null);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [spaces, setSpaces] = useState<SpaceRow[] | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>({ kind: 'none' });

  const load = useCallback(async () => {
    try {
      const res = await api<{ defaultPool: string; pools: Pool[] }>('/admin/storage');
      setPools(res.pools);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  const loadSpaces = useCallback(async (q: string) => {
    try {
      setSpaces(
        await api<SpaceRow[]>(`/admin/storage/spaces${q ? `?q=${encodeURIComponent(q)}` : ''}`),
      );
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    api<Preset[]>('/admin/storage/providers').then(setPresets, () => {});
  }, [load]);

  useEffect(() => {
    const t = setTimeout(() => void loadSpaces(query.trim()), query ? 250 : 0);
    return () => clearTimeout(t);
  }, [query, loadSpaces]);

  const act = (p: Promise<unknown>, message: string) =>
    p
      .then(() => {
        toast.show(message);
        return Promise.all([load(), loadSpaces(query.trim())]);
      })
      .catch((err: Error) => setError(err.message));

  async function check(pool: Pool) {
    setDialog({ kind: 'check', pool, steps: null });
    try {
      const result = await api<{ ok: boolean; steps: ProbeStep[] }>(
        `/admin/storage/pools/${pool.id}/check`,
        {
          method: 'POST',
        },
      );
      setDialog({ kind: 'check', pool, steps: result.steps });
      void load();
    } catch (err) {
      setDialog({ kind: 'none' });
      setError((err as Error).message);
    }
  }

  const defaultPool = pools?.find((p) => p.isDefault);
  const writable = pools?.filter((p) => p.acceptingWrites) ?? [];

  function menu(pool: Pool): MenuEntry[] {
    const entries: MenuEntry[] = [
      { label: 'Test connection', icon: <Zap size={16} />, onSelect: () => void check(pool) },
    ];
    if (!pool.isDefault && pool.acceptingWrites) {
      entries.push({
        label: 'Make default',
        icon: <Star size={16} />,
        onSelect: () =>
          void act(
            api('/admin/storage/default', { method: 'PUT', body: { poolId: pool.id } }),
            `New files now go to “${pool.name}” by default`,
          ),
      });
    }
    if (!pool.builtin) {
      entries.push({
        label: 'Edit…',
        icon: <Pencil size={16} />,
        onSelect: () => setDialog({ kind: 'edit', pool }),
      });
      if (!pool.isDefault) {
        entries.push(
          pool.acceptingWrites
            ? {
                label: 'Pause new files',
                icon: <Pause size={16} />,
                onSelect: () =>
                  void act(
                    api(`/admin/storage/pools/${pool.id}`, {
                      method: 'PATCH',
                      body: { acceptingWrites: false },
                    }),
                    `“${pool.name}” paused: existing files stay readable, new files go elsewhere`,
                  ),
              }
            : {
                label: 'Resume new files',
                icon: <Play size={16} />,
                onSelect: () =>
                  void act(
                    api(`/admin/storage/pools/${pool.id}`, {
                      method: 'PATCH',
                      body: { acceptingWrites: true },
                    }),
                    `“${pool.name}” accepts new files again`,
                  ),
              },
        );
      }
      entries.push('separator', {
        label: 'Remove…',
        icon: <Trash2 size={16} />,
        danger: true,
        onSelect: () => setDialog({ kind: 'remove', pool }),
      });
    } else {
      entries.push({
        label: 'Rename…',
        icon: <Pencil size={16} />,
        onSelect: () => setDialog({ kind: 'rename', pool }),
      });
    }
    return entries;
  }

  return (
    <main className="explorer admin-page">
      <div className="explorer-header">
        <div className="header-row">
          <h1 className="page-title">Storage</h1>
          <span className="grow" />
          <button
            type="button"
            className="button"
            onClick={() => setDialog({ kind: 'add' })}
            disabled={!presets.length}
          >
            <Plus size={16} /> Add storage
          </button>
        </div>
        <p className="meta" style={{ margin: 0 }}>
          Storage pools are the buckets and server folders Keepbox keeps file contents in. New files
          go to their space’s pool, or to the default. Files never move on their own: changing a
          pool affects new uploads only.
        </p>
      </div>
      <ErrorAlert message={error} />

      <section aria-labelledby="pools-heading">
        <h2 id="pools-heading" className="section-title">
          Pools
        </h2>
        {pools === null ? (
          <p className="meta">Loading…</p>
        ) : (
          <div className="pool-grid">
            {pools.map((p) => (
              <article key={p.id} className="pool-card" aria-label={p.name}>
                <header>
                  <span className="pool-icon" aria-hidden="true">
                    {p.builtin || p.provider === 'local' ? (
                      <HardDrive size={20} />
                    ) : (
                      <Database size={20} />
                    )}
                  </span>
                  <div className="grow">
                    <h3>{p.name}</h3>
                    <span className="meta">
                      {providerLabel(p.provider, presets)} · <code>{p.id}</code>
                    </span>
                  </div>
                  <DropdownMenuButton
                    entries={menu(p)}
                    trigger={
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Actions for ${p.name}`}
                      >
                        <EllipsisVertical size={18} />
                      </button>
                    }
                  />
                </header>
                <div className="badges">
                  {p.isDefault && <span className="badge accent">Default</span>}
                  {!p.acceptingWrites && <span className="badge warn">Paused for new files</span>}
                  {p.lastCheck &&
                    (p.lastCheck.ok ? (
                      <span className="badge ok" title={`Checked ${when(p.lastCheck.at)}`}>
                        <CircleCheck size={13} /> Connected
                      </span>
                    ) : (
                      <span className="badge danger" title={p.lastCheck.error ?? ''}>
                        <CircleAlert size={13} /> Last test failed
                      </span>
                    ))}
                </div>
                <dl className="pool-facts">
                  {p.builtin ? (
                    <>
                      <div>
                        <dt>Configured by</dt>
                        <dd>Server environment (STORAGE_DRIVER)</dd>
                      </div>
                      {p.path && (
                        <div>
                          <dt>Folder</dt>
                          <dd className="truncate" title={p.path}>
                            <code>{p.path}</code>
                          </dd>
                        </div>
                      )}
                    </>
                  ) : p.provider === 'local' ? (
                    <div>
                      <dt>Folder</dt>
                      <dd className="truncate" title={p.path ?? ''}>
                        <code>{p.path}</code>
                      </dd>
                    </div>
                  ) : (
                    <>
                      <div>
                        <dt>Bucket</dt>
                        <dd>
                          {p.bucket} <span className="meta">({p.region})</span>
                        </dd>
                      </div>
                      {p.endpoint && (
                        <div>
                          <dt>Endpoint</dt>
                          <dd className="truncate" title={p.endpoint}>
                            {p.endpoint}
                          </dd>
                        </div>
                      )}
                      <div>
                        <dt>Access key</dt>
                        <dd>••••{p.accessKeyHint}</dd>
                      </div>
                    </>
                  )}
                  <div>
                    <dt>Stored</dt>
                    <dd>
                      {formatSize(p.usage.bytes)} · {p.usage.objects.toLocaleString()} object
                      {p.usage.objects === 1 ? '' : 's'}
                    </dd>
                  </div>
                  <div>
                    <dt>New files from</dt>
                    <dd>
                      {p.isDefault
                        ? p.usage.spaces
                          ? `${p.usage.spaces}, plus every space without its own`
                          : 'Every space without its own'
                        : p.usage.spaces}
                    </dd>
                  </div>
                </dl>
              </article>
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="spaces-heading">
        <div className="header-row" style={{ marginTop: 28 }}>
          <h2 id="spaces-heading" className="section-title" style={{ margin: 0 }}>
            Where new files go
          </h2>
          <span className="grow" />
          <div className="search small">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              aria-label="Find a person or space"
              placeholder="Find a person or space"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>
        {spaces === null ? (
          <p className="meta">Loading…</p>
        ) : spaces.length === 0 ? (
          <p className="meta">No spaces match.</p>
        ) : (
          <div className="table-wrap">
            <table className="space-table">
              <thead>
                <tr>
                  <th scope="col">Space</th>
                  <th scope="col">Used</th>
                  <th scope="col">Storage for new files</th>
                </tr>
              </thead>
              <tbody>
                {spaces.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <span className="space-name">
                        {s.kind === 'team' ? <UsersRound size={16} /> : <UserRound size={16} />}
                        <span>
                          {s.kind === 'personal' && s.owner ? s.owner.name : s.name}
                          <small>
                            {s.kind === 'personal' ? (s.owner?.email ?? 'Personal') : 'Team space'}
                          </small>
                        </span>
                      </span>
                    </td>
                    <td className="meta">{formatSize(s.usedBytes)}</td>
                    <td>
                      <select
                        className="select"
                        aria-label={`Storage for ${s.kind === 'personal' && s.owner ? s.owner.name : s.name}`}
                        value={s.storagePool ?? ''}
                        onChange={(e) => {
                          const poolId = e.target.value || null;
                          const label = poolId
                            ? pools?.find((p) => p.id === poolId)?.name
                            : 'the default';
                          void act(
                            api(`/admin/storage/spaces/${s.id}`, {
                              method: 'PUT',
                              body: { poolId },
                            }),
                            `New files in “${s.kind === 'personal' && s.owner ? s.owner.name : s.name}” now go to ${label}`,
                          );
                        }}
                      >
                        <option value="">Default ({defaultPool?.name ?? 'built-in'})</option>
                        {writable.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                        {s.storagePool && !writable.some((p) => p.id === s.storagePool) && (
                          <option value={s.storagePool} disabled>
                            {pools?.find((p) => p.id === s.storagePool)?.name ?? s.storagePool}{' '}
                            (paused)
                          </option>
                        )}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {(dialog.kind === 'add' || dialog.kind === 'edit') && (
        <PoolDialog
          presets={presets}
          {...(dialog.kind === 'edit' && { pool: dialog.pool })}
          onClose={() => setDialog({ kind: 'none' })}
          onSaved={(message) => {
            setDialog({ kind: 'none' });
            toast.show(message);
            void load();
          }}
        />
      )}
      {dialog.kind === 'check' && (
        <Dialog
          open
          onOpenChange={(o) => !o && setDialog({ kind: 'none' })}
          title={`Testing “${dialog.pool.name}”`}
        >
          <ProbeSteps
            steps={dialog.steps}
            running={dialog.steps === null}
            local={!!dialog.pool.path}
          />
          <div className="actions">
            <button
              type="button"
              className="button secondary"
              onClick={() => setDialog({ kind: 'none' })}
            >
              Close
            </button>
          </div>
        </Dialog>
      )}
      {dialog.kind === 'rename' && (
        <NameDialog
          open
          title="Rename pool"
          initial={dialog.pool.name}
          submitLabel="Rename"
          onClose={() => setDialog({ kind: 'none' })}
          onSubmit={async (name) => {
            await api(`/admin/storage/pools/${dialog.pool.id}`, {
              method: 'PATCH',
              body: { name },
            });
            setDialog({ kind: 'none' });
            toast.show('Renamed');
            await load();
          }}
        />
      )}
      {dialog.kind === 'remove' && (
        <ConfirmDialog
          open
          title={`Remove “${dialog.pool.name}”?`}
          body={
            dialog.pool.usage.objects > 0
              ? `This pool still holds ${dialog.pool.usage.objects.toLocaleString()} stored object(s), so Keepbox won’t remove it. Files must be deleted or moved first.`
              : dialog.pool.provider === 'local'
                ? 'Keepbox will forget this pool. Nothing in the folder is deleted.'
                : 'Keepbox will forget this pool and its keys. Nothing in the bucket is deleted.'
          }
          confirmLabel="Remove"
          onClose={() => setDialog({ kind: 'none' })}
          onConfirm={() => {
            const pool = dialog.pool;
            setDialog({ kind: 'none' });
            void act(
              api(`/admin/storage/pools/${pool.id}`, { method: 'DELETE' }),
              `Removed “${pool.name}”`,
            );
          }}
        />
      )}
    </main>
  );
}
