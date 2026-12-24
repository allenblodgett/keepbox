'use client';

import { Check, ChevronLeft, LoaderCircle, X } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { Dialog } from '../../../../components/ui';
import { api, ApiError } from '../../../../lib/api';
import {
  LOCAL_STEP_LABEL,
  STEP_LABEL,
  type Pool,
  type Preset,
  type ProbeStep,
  type Provider,
} from './types';

const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

/** The checklist shown after a connection test. */
export function ProbeSteps({
  steps,
  running,
  local = false,
}: {
  steps: ProbeStep[] | null;
  running: boolean;
  local?: boolean;
}) {
  if (!steps && !running) return null;
  const order: ProbeStep['step'][] = ['list', 'write', 'read', 'multipart', 'delete'];
  const failedAt = steps?.findIndex((s) => !s.ok) ?? -1;
  return (
    <ol className="probe" aria-label="Connection test" aria-live="polite">
      {order.map((step, i) => {
        const result = steps?.find((s) => s.step === step);
        const skipped = !running && steps && !result && failedAt >= 0 && i > failedAt;
        return (
          <li
            key={step}
            data-state={running ? 'running' : result ? (result.ok ? 'ok' : 'failed') : 'skipped'}
          >
            <span className="probe-icon" aria-hidden="true">
              {running ? (
                <LoaderCircle size={16} className="spin" />
              ) : result?.ok ? (
                <Check size={16} />
              ) : result ? (
                <X size={16} />
              ) : (
                '–'
              )}
            </span>
            <span className="grow">
              {(local ? LOCAL_STEP_LABEL : STEP_LABEL)[step]}
              {result?.error && <small>{result.error}</small>}
              {skipped && <small>Not tried</small>}
            </span>
            {result?.ok && <span className="meta">{result.ms} ms</span>}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Add or edit a pool: an S3-compatible bucket, or a folder on the server. Saving always runs the connection test
 * on the server first, and nothing is saved unless every step passes.
 */
export function PoolDialog({
  presets,
  pool,
  onClose,
  onSaved,
}: {
  presets: Preset[];
  /** Editing an existing pool; omitted when adding one. */
  pool?: Pool;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const editing = pool !== undefined;
  const [provider, setProvider] = useState<Provider | 'local' | null>(
    editing ? (pool.provider as Provider | 'local') : null,
  );
  const local = provider === 'local';
  const [path, setPath] = useState(pool?.path ?? '');
  const preset = useMemo(() => presets.find((p) => p.id === provider) ?? null, [presets, provider]);
  const [name, setName] = useState(pool?.name ?? '');
  const [id, setId] = useState(pool?.id ?? '');
  const [idTouched, setIdTouched] = useState(editing);
  const [endpoint, setEndpoint] = useState(pool?.endpoint ?? '');
  const [region, setRegion] = useState(pool?.region ?? '');
  const [bucket, setBucket] = useState(pool?.bucket ?? '');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secret, setSecret] = useState('');
  const [pathStyle, setPathStyle] = useState(pool?.forcePathStyle ?? false);
  const [sse, setSse] = useState(pool?.serverSideEncryption ?? false);
  const [steps, setSteps] = useState<ProbeStep[] | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const holdsData = (pool?.usage.objects ?? 0) > 0;

  function choose(p: Preset) {
    setProvider(p.id);
    setRegion(p.defaultRegion);
    setPathStyle(p.forcePathStyle);
    setSse(false);
    setSteps(null);
  }

  const connection = () => (local ? { provider, path: path.trim() } : s3Connection());

  const s3Connection = () => ({
    provider,
    endpoint: preset?.endpoint === 'required' ? endpoint.trim() || null : null,
    region: region.trim(),
    bucket: bucket.trim(),
    forcePathStyle: pathStyle,
    serverSideEncryption: sse,
    ...(accessKeyId.trim() && { accessKeyId: accessKeyId.trim() }),
    ...(secret && { secretAccessKey: secret }),
  });

  async function test() {
    setError(null);
    setBusy('test');
    setSteps(null);
    try {
      const result = await api<{ ok: boolean; steps: ProbeStep[] }>('/admin/storage/test', {
        body: { ...connection(), ...(editing && { poolId: pool.id }) },
      });
      setSteps(result.steps);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy('save');
    try {
      if (editing) {
        const changed: Record<string, unknown> = {};
        if (name !== pool.name) changed.name = name;
        if (local) {
          if (path.trim() !== pool.path) changed.path = path.trim();
          if (Object.keys(changed).length === 0) return onClose();
          await api(`/admin/storage/pools/${pool.id}`, { method: 'PATCH', body: changed });
          return onSaved(`Saved “${name}”`);
        }
        const c = s3Connection();
        if (c.endpoint !== pool.endpoint) changed.endpoint = c.endpoint;
        if (c.region !== pool.region) changed.region = c.region;
        if (c.bucket !== pool.bucket) changed.bucket = c.bucket;
        if (c.forcePathStyle !== pool.forcePathStyle) changed.forcePathStyle = c.forcePathStyle;
        if (c.serverSideEncryption !== pool.serverSideEncryption)
          changed.serverSideEncryption = c.serverSideEncryption;
        if (c.accessKeyId) changed.accessKeyId = c.accessKeyId;
        if (c.secretAccessKey) changed.secretAccessKey = c.secretAccessKey;
        if (Object.keys(changed).length === 0) return onClose();
        await api(`/admin/storage/pools/${pool.id}`, { method: 'PATCH', body: changed });
        onSaved(`Saved “${name}”`);
      } else {
        await api('/admin/storage/pools', { body: { id, name: name.trim(), ...connection() } });
        onSaved(`Added “${name.trim()}”`);
      }
    } catch (err) {
      const problem = err instanceof ApiError ? err.problem : null;
      if (problem && Array.isArray(problem.steps)) setSteps(problem.steps as ProbeStep[]);
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  // Step 1 (adding only): pick where the files go.
  if (!preset && !local) {
    return (
      <Dialog open onOpenChange={(o) => !o && onClose()} title="Add storage" wide>
        <p className="meta" style={{ marginTop: 0 }}>
          Where should this storage live? Use a disk on this server, or any service that speaks the
          S3 API.
        </p>
        <div className="provider-grid">
          <button
            type="button"
            className="provider-card"
            onClick={() => {
              setProvider('local');
              setSteps(null);
            }}
          >
            <strong>Folder on this server</strong>
            <span>A disk, RAID array or network mount, e.g. /srv/keepbox</span>
          </button>
          {presets.map((p) => (
            <button key={p.id} type="button" className="provider-card" onClick={() => choose(p)}>
              <strong>{p.label}</strong>
              <span>
                {p.endpoint === 'none' ? 'AWS regions' : (p.endpointHint ?? 'Custom endpoint')}
              </span>
            </button>
          ))}
        </div>
      </Dialog>
    );
  }

  if (local) {
    return (
      <Dialog
        open
        onOpenChange={(o) => !o && onClose()}
        title={editing ? `Edit “${pool.name}”` : 'Add a folder on this server'}
        wide
      >
        <form className="form pool-form" onSubmit={(e) => void save(e)}>
          {!editing && (
            <button type="button" className="button ghost back" onClick={() => setProvider(null)}>
              <ChevronLeft size={16} /> Choose another provider
            </button>
          )}
          <ErrorAlert message={error} />
          <p className="meta hint">
            Keepbox stores files in an empty folder on the machine it runs on. Inside it, each space
            gets a folder showing its files under their real names (read-only), and Keepbox keeps
            versions and thumbnails in a hidden .keepbox folder. Create the folder first, on the disk
            you want to use, and give the account Keepbox runs as read and write access. If Keepbox
            runs in Docker, mount the folder into both the api and worker containers and enter the
            path as the containers see it.
          </p>
          <div className="two-col">
            <div className="field">
              <label htmlFor="pool-name">Name</label>
              <input
                id="pool-name"
                required
                maxLength={80}
                value={name}
                placeholder="e.g. Big disk"
                onChange={(e) => {
                  setName(e.target.value);
                  if (!idTouched) setId(slug(e.target.value));
                }}
              />
            </div>
            <div className="field">
              <label htmlFor="pool-id">ID</label>
              <input
                id="pool-id"
                required
                disabled={editing}
                pattern="[a-z0-9][a-z0-9\-]{1,39}"
                title="2–40 lowercase letters, digits and dashes"
                value={id}
                onChange={(e) => {
                  setIdTouched(true);
                  setId(e.target.value);
                }}
              />
            </div>
          </div>
          <div className="field">
            <label htmlFor="pool-path">Folder</label>
            <input
              id="pool-path"
              required
              disabled={holdsData}
              autoComplete="off"
              spellCheck={false}
              placeholder="/srv/keepbox"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
          </div>
          {holdsData && (
            <p className="meta" style={{ margin: 0 }}>
              This pool holds files, so its folder is fixed. To use another disk, add a new pool and
              move spaces to it.
            </p>
          )}
          <ProbeSteps steps={steps} running={busy === 'test'} local />
          <p className="meta" style={{ margin: 0 }}>
            Saving checks the folder first: Keepbox writes, reads and removes a small test file.
          </p>
          <div className="actions">
            <button
              type="submit"
              className="button"
              disabled={busy !== null || !id || !name.trim() || !path.trim()}
            >
              {busy === 'save' ? 'Checking and saving…' : editing ? 'Save changes' : 'Add storage'}
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy !== null || !path.trim()}
              onClick={() => void test()}
            >
              Test folder
            </button>
            <button type="button" className="button ghost" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      </Dialog>
    );
  }
  if (!preset) return null;

  const canTest =
    !!bucket.trim() &&
    !!region.trim() &&
    (preset.endpoint === 'none' || !!endpoint.trim()) &&
    (editing || (!!accessKeyId.trim() && !!secret));

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={editing ? `Edit “${pool.name}”` : `Add ${preset.label} storage`}
      wide
    >
      <form className="form pool-form" onSubmit={(e) => void save(e)}>
        {!editing && (
          <button type="button" className="button ghost back" onClick={() => setProvider(null)}>
            <ChevronLeft size={16} /> Choose another provider
          </button>
        )}
        <ErrorAlert message={error} />
        <p className="meta hint">{preset.docs}</p>

        <div className="two-col">
          <div className="field">
            <label htmlFor="pool-name">Name</label>
            <input
              id="pool-name"
              required
              maxLength={80}
              value={name}
              placeholder="e.g. Archive (R2)"
              onChange={(e) => {
                setName(e.target.value);
                if (!idTouched) setId(slug(e.target.value));
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="pool-id">ID</label>
            <input
              id="pool-id"
              required
              disabled={editing}
              pattern="[a-z0-9][a-z0-9\-]{1,39}"
              title="2–40 lowercase letters, digits and dashes"
              value={id}
              onChange={(e) => {
                setIdTouched(true);
                setId(e.target.value);
              }}
            />
          </div>
        </div>

        {preset.endpoint === 'required' && (
          <div className="field">
            <label htmlFor="pool-endpoint">Endpoint URL</label>
            <input
              id="pool-endpoint"
              type="url"
              required
              disabled={holdsData}
              placeholder={preset.endpointHint}
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
            />
          </div>
        )}
        <div className="two-col">
          <div className="field">
            <label htmlFor="pool-bucket">Bucket</label>
            <input
              id="pool-bucket"
              required
              disabled={holdsData}
              autoComplete="off"
              value={bucket}
              onChange={(e) => setBucket(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="pool-region">Region</label>
            <input
              id="pool-region"
              required
              value={region}
              title={preset.regionHint}
              onChange={(e) => setRegion(e.target.value)}
            />
          </div>
        </div>
        {holdsData && (
          <p className="meta" style={{ margin: 0 }}>
            This pool holds files, so its endpoint and bucket are fixed. To use another bucket, add
            a new pool and move spaces to it.
          </p>
        )}

        <div className="two-col">
          <div className="field">
            <label htmlFor="pool-key">Access key ID</label>
            <input
              id="pool-key"
              required={!editing}
              autoComplete="off"
              spellCheck={false}
              placeholder={
                editing && pool.accessKeyHint ? `••••${pool.accessKeyHint} (unchanged)` : ''
              }
              value={accessKeyId}
              onChange={(e) => setAccessKeyId(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="pool-secret">Secret access key</label>
            <input
              id="pool-secret"
              type="password"
              required={!editing || !!accessKeyId}
              autoComplete="new-password"
              placeholder={editing ? 'Leave blank to keep the current secret' : ''}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
          </div>
        </div>

        <details className="advanced">
          <summary>Advanced</summary>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={pathStyle}
              onChange={(e) => setPathStyle(e.target.checked)}
            />
            Path-style addressing{' '}
            <span className="meta">(endpoint/bucket/key — most self-hosted servers need this)</span>
          </label>
          {preset.supportsSse && (
            <label className="checkbox-row">
              <input type="checkbox" checked={sse} onChange={(e) => setSse(e.target.checked)} />
              Ask the provider to encrypt objects at rest (SSE-S3)
            </label>
          )}
        </details>

        <ProbeSteps steps={steps} running={busy === 'test'} />

        <p className="meta" style={{ margin: 0 }}>
          Keys are encrypted before they’re stored and are never shown again. Saving runs the
          connection test first.
        </p>
        <div className="actions">
          <button type="submit" className="button" disabled={busy !== null || !id || !name.trim()}>
            {busy === 'save' ? 'Testing and saving…' : editing ? 'Save changes' : 'Add storage'}
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={busy !== null || !canTest}
            onClick={() => void test()}
          >
            Test connection
          </button>
          <button type="button" className="button ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}
