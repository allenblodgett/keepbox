'use client';

import { CheckCircle2, ChevronDown, ChevronUp, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { FileIcon } from '../../../components/file-icon';
import { formatSize } from './format';
import { fileKind } from './types';
import type { UploadHandle } from './uploader';

export interface UploadItem {
  id: number;
  name: string;
  loaded: number;
  total: number;
  note?: string;
  error?: string;
  done?: boolean;
  handle?: UploadHandle;
  /** The picked file, for a preview of pictures. */
  file?: File;
}

/** Pictures every browser can show straight from the disk. */
const PREVIEWABLE = /^image\/(jpeg|png|gif|webp|avif|bmp|svg\+xml)$/;

/** A small preview of a picked picture, read locally (nothing extra is downloaded). */
function Preview({ file }: { file: File }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  if (failed) return <FileIcon kind="image" size={22} />;
  return url ? (
    <img
      className="upload-preview"
      src={url}
      alt=""
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  ) : (
    <span className="upload-preview" />
  );
}

/** Bottom-right upload tray, as in Drive. */
export function UploadPanel({ uploads, onClear }: { uploads: UploadItem[]; onClear: () => void }) {
  const [collapsed, setCollapsed] = useState(false);
  if (uploads.length === 0) return null;
  const active = uploads.filter((u) => !u.done && !u.error).length;
  const title =
    active > 0
      ? `Uploading ${active} item${active === 1 ? '' : 's'}`
      : `${uploads.filter((u) => u.done).length} upload${uploads.length === 1 ? '' : 's'} complete`;

  return (
    <section className="upload-panel" aria-label="Uploads">
      <header>
        <span className="grow" aria-live="polite">
          {title}
        </span>
        <button
          type="button"
          className="icon-btn"
          aria-label={collapsed ? 'Expand uploads' : 'Collapse uploads'}
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
        </button>
        {active === 0 && (
          <button type="button" className="icon-btn" aria-label="Close uploads" onClick={onClear}>
            <X size={18} />
          </button>
        )}
      </header>
      {!collapsed && (
        <ul>
          {uploads.map((u) => (
            <li key={u.id}>
              {u.file && PREVIEWABLE.test(u.file.type) ? (
                <Preview file={u.file} />
              ) : (
                <FileIcon
                  kind={fileKind({ kind: 'file', name: u.name, mimeType: null })}
                  size={22}
                />
              )}
              <span className="name" title={u.name}>
                {u.name}
              </span>
              {u.done ? (
                <CheckCircle2 size={18} color="var(--accent)" aria-label="Done" />
              ) : u.error ? (
                <span />
              ) : (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Cancel ${u.name}`}
                  onClick={() => u.handle?.cancel()}
                >
                  <X size={16} />
                </button>
              )}
              {!u.done && !u.error && <progress max={u.total || 1} value={u.loaded} />}
              <span className={`sub${u.error ? ' error' : ''}`}>
                {u.error ??
                  (u.done
                    ? `${u.note ? `${u.note} · ` : ''}${formatSize(u.total)}`
                    : u.note === 'Waiting'
                      ? `Waiting · ${formatSize(u.total)}`
                      : `${u.note ? `${u.note} · ` : ''}${formatSize(u.loaded)} of ${formatSize(u.total)}`)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
