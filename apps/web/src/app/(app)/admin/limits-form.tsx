'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../../../lib/api';

interface PoolOption {
  id: string;
  name: string;
  acceptingWrites: boolean;
  isDefault: boolean;
}

const GB = 1024 ** 3;

/**
 * Quota and storage pool for one space (administrators). Blank quota means
 * the installation default; "Default" pool means the installation default.
 */
export function LimitsForm({
  quotaBytes,
  storagePool,
  onSave,
}: {
  quotaBytes: number | null;
  storagePool: string | null;
  onSave: (body: { quotaBytes: number | null; storagePool: string | null }) => Promise<unknown>;
}) {
  const [pools, setPools] = useState<PoolOption[]>([]);
  const [quota, setQuota] = useState(
    quotaBytes === null ? '' : String(+(quotaBytes / GB).toFixed(2)),
  );
  const [pool, setPool] = useState(storagePool ?? '');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ pools: PoolOption[] }>('/admin/storage')
      .then((r) => setPools(r.pools))
      .catch(() => {});
  }, []);

  const dirty =
    quota !== (quotaBytes === null ? '' : String(+(quotaBytes / GB).toFixed(2))) ||
    pool !== (storagePool ?? '');
  const defaultPool = pools.find((p) => p.isDefault);

  function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    void onSave({
      quotaBytes: quota.trim() === '' ? null : Math.round(Number(quota) * GB),
      storagePool: pool || null,
    }).finally(() => setBusy(false));
  }

  return (
    <form className="limits-form" onSubmit={submit}>
      <div className="field">
        <label htmlFor="limit-quota">Storage quota (GB)</label>
        <input
          id="limit-quota"
          type="number"
          min={0}
          step="any"
          inputMode="decimal"
          placeholder="Installation default"
          value={quota}
          onChange={(e) => setQuota(e.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor="limit-pool">New files are stored in</label>
        <select
          id="limit-pool"
          className="select"
          value={pool}
          onChange={(e) => setPool(e.target.value)}
        >
          <option value="">Default ({defaultPool?.name ?? 'built-in'})</option>
          {pools
            .filter((p) => p.acceptingWrites || p.id === storagePool)
            .map((p) => (
              <option key={p.id} value={p.id} disabled={!p.acceptingWrites}>
                {p.name}
                {p.acceptingWrites ? '' : ' (paused)'}
              </option>
            ))}
        </select>
      </div>
      <button type="submit" className="button secondary" disabled={!dirty || busy}>
        Save limits
      </button>
    </form>
  );
}
