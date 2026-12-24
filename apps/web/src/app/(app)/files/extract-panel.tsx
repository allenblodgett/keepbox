'use client';

import { CheckCircle2, ChevronDown, ChevronUp, FolderOpen, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { FileIcon } from '../../../components/file-icon';
import { api } from '../../../lib/api';
import { formatSize } from './format';

export interface ExtractJob {
  id: string;
  nodeId: string;
  spaceId: string;
  archiveName: string;
  targetId: string | null;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  totalEntries: number | null;
  doneEntries: number;
  totalBytes: number | null;
  doneBytes: number;
  skipped: number;
  error: string | null;
}

const active = (j: ExtractJob) => j.status === 'queued' || j.status === 'running';

/**
 * Archives being extracted on the server (CLOUD-51): progress, cancel, and a
 * way to the new folder. Survives reloads (it asks the server what's running).
 */
export function useExtractJobs() {
  const [jobs, setJobs] = useState<ExtractJob[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const refresh = useCallback(async () => {
    const all = await api<ExtractJob[]>('/files/extract-jobs').catch(() => null);
    if (!all) return;
    setJobs((prev) => {
      // Keep jobs this tab knows about (and running ones); drop ones it dismissed.
      const known = new Set(prev.map((j) => j.id));
      return all.filter((j) => known.has(j.id) || active(j));
    });
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // While anything runs, check its progress a few times a second.
  useEffect(() => {
    clearTimeout(timer.current);
    if (jobs.some(active)) timer.current = setTimeout(() => void refresh(), 700);
    return () => clearTimeout(timer.current);
  }, [jobs, refresh]);

  return {
    jobs,
    add: (job: ExtractJob) => setJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]),
    cancel: (id: string) =>
      void api(`/files/extract-jobs/${id}/cancel`, { method: 'POST' }).then(refresh, () => {}),
    clear: () => setJobs((prev) => prev.filter(active)),
  };
}

export function ExtractPanel({
  jobs,
  onCancel,
  onClear,
  onOpen,
}: {
  jobs: ExtractJob[];
  onCancel: (id: string) => void;
  onClear: () => void;
  onOpen: (job: ExtractJob) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  if (jobs.length === 0) return null;
  const running = jobs.filter(active).length;
  const title = running
    ? `Extracting ${running} archive${running === 1 ? '' : 's'}`
    : `${jobs.length} extraction${jobs.length === 1 ? '' : 's'} finished`;

  return (
    <section className="upload-panel extract-panel" aria-label="Extractions">
      <header>
        <span className="grow" aria-live="polite">
          {title}
        </span>
        <button
          type="button"
          className="icon-btn"
          aria-label={collapsed ? 'Expand extractions' : 'Collapse extractions'}
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
        </button>
        {running === 0 && (
          <button
            type="button"
            className="icon-btn"
            aria-label="Close extractions"
            onClick={onClear}
          >
            <X size={18} />
          </button>
        )}
      </header>
      {!collapsed && (
        <ul>
          {jobs.map((j) => {
            const total = j.totalBytes ?? 0;
            const sub =
              j.status === 'failed'
                ? (j.error ?? 'Extraction stopped')
                : j.status === 'cancelled'
                  ? `Stopped after ${j.doneEntries} item${j.doneEntries === 1 ? '' : 's'}`
                  : j.status === 'done'
                    ? `${j.doneEntries - j.skipped} item${j.doneEntries - j.skipped === 1 ? '' : 's'} · ${formatSize(j.doneBytes)}`
                    : j.totalEntries === null
                      ? 'Reading the archive…'
                      : `${j.doneEntries} of ${j.totalEntries} items · ${formatSize(j.doneBytes)} of ${formatSize(total)}`;
            return (
              <li key={j.id}>
                <FileIcon kind="archive" size={22} />
                <span className="name" title={j.archiveName}>
                  {j.archiveName}
                </span>
                {j.status === 'done' ? (
                  j.targetId ? (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Open ${j.archiveName} folder`}
                      onClick={() => onOpen(j)}
                    >
                      <FolderOpen size={18} />
                    </button>
                  ) : (
                    <CheckCircle2 size={18} color="var(--accent)" aria-label="Done" />
                  )
                ) : active(j) ? (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Stop extracting ${j.archiveName}`}
                    onClick={() => onCancel(j.id)}
                  >
                    <X size={16} />
                  </button>
                ) : (
                  <span />
                )}
                {active(j) &&
                  (j.totalEntries === null ? (
                    // Still reading the archive's contents: no totals yet.
                    <progress aria-label={`${j.archiveName} progress`} />
                  ) : (
                    <progress
                      aria-label={`${j.archiveName} progress`}
                      max={total || j.totalEntries || 1}
                      value={total ? j.doneBytes : j.doneEntries}
                    />
                  ))}
                <span className={`sub${j.status === 'failed' ? ' error' : ''}`}>{sub}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
