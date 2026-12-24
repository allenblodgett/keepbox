'use client';

import { Download, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ErrorAlert } from '../../../components/auth-card';
import { Dialog } from '../../../components/ui';
import { api } from '../../../lib/api';
import { formatSize } from './format';
import { contentUrl, type FileNode } from './types';

interface Version {
  id: string;
  versionNumber: number;
  size: number;
  restoredFromId: string | null;
  createdAt: string;
}

export function VersionsDialog({
  node,
  canRestore,
  onClose,
  onRestored,
}: {
  node: FileNode;
  canRestore: boolean;
  onClose: () => void;
  onRestored: () => void;
}) {
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      api<Version[]>(`/files/${node.id}/versions`)
        .then(setVersions)
        .catch((err: Error) => setError(err.message)),
    [node.id],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const numberOf = (id: string | null) => versions?.find((v) => v.id === id)?.versionNumber;

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Version history`}
      description={`${node.name} — restoring makes an older version current again. Every version is kept.`}
      wide
    >
      <ErrorAlert message={error} />
      {versions === null ? (
        <p className="meta">Loading…</p>
      ) : (
        <ul className="row-list">
          {versions.map((v, i) => (
            <li key={v.id}>
              <div>
                <div>
                  Version {v.versionNumber}
                  {i === 0 && <span className="badge">Current</span>}
                </div>
                <div className="meta">
                  {new Date(v.createdAt).toLocaleString(undefined, {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  })}{' '}
                  · {formatSize(v.size)}
                  {v.restoredFromId &&
                    ` · restored from version ${numberOf(v.restoredFromId) ?? '?'}`}
                </div>
              </div>
              <div className="actions">
                <a
                  className="icon-btn"
                  href={contentUrl(node.id, { version: v.id })}
                  download={node.name}
                  aria-label={`Download version ${v.versionNumber}`}
                >
                  <Download size={17} />
                </a>
                {canRestore && i > 0 && (
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() =>
                      void api(`/files/${node.id}/versions/${v.id}/restore`, { method: 'POST' })
                        .then(() => {
                          onRestored();
                          return load();
                        })
                        .catch((err: Error) => setError(err.message))
                    }
                  >
                    <RotateCcw size={15} /> Restore
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
