'use client';

import { ChevronRight, Download, FolderOpen, Lock, Upload, UploadCloud } from 'lucide-react';
import { LogoMark } from '../../../components/logo';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from 'react';
import { ErrorAlert } from '../../../components/auth-card';
import { idParam } from '../../../lib/ids';
import { FileIcon } from '../../../components/file-icon';
import { useToast } from '../../../components/ui';
import { formatSize } from '../../(app)/files/format';
import { fileKind, isBrowserImage, type FileNode } from '../../(app)/files/types';
import { UploadPanel, type UploadItem } from '../../(app)/files/upload-panel';
import { Viewer } from '../../(app)/files/viewer';
import { PublicAlbum } from './public-album';
import {
  OfficeEditor,
  opensInOffice,
  type OfficeCapabilities,
  type OfficeSession,
} from '../../(app)/files/office-editor';

interface Info {
  name: string;
  kind: 'folder' | 'file' | 'album';
  scope: 'view' | 'upload' | 'edit';
  requiresPassword: boolean;
  expiresAt: string | null;
  size: number | null;
  mimeType: string | null;
}

interface Item {
  id: string;
  parentId: string | null;
  kind: 'folder' | 'file';
  name: string;
  size: number | null;
  mimeType: string | null;
  updatedAt: string;
  modifiedAt: string;
}

/** The viewer and icons work on FileNode; public items carry everything they need. */
const asNode = (i: Item): FileNode => ({ ...i, spaceId: '', trashedAt: null });

async function call<T>(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; data: T | null; title?: string }> {
  const res = await fetch(url, { credentials: 'same-origin', ...init });
  if (res.ok)
    return { status: res.status, data: (res.status === 204 ? null : await res.json()) as T };
  const problem = (await res.json().catch(() => null)) as { title?: string } | null;
  return { status: res.status, data: null, ...(problem?.title && { title: problem.title }) };
}

/**
 * A public share link (CLOUD-21): no account needed. Folders and files can be
 * browsed, previewed (photos in the same viewer as the app) and downloaded,
 * or, for file-drop links, only uploaded to.
 */
export function PublicLink({ token }: { token: string }) {
  const base = `/api/v1/public/links/${token}`;
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const folder = idParam(params.get('folder'));
  const toast = useToast();

  const [info, setInfo] = useState<Info | null>(null);
  const [state, setState] = useState<'loading' | 'unavailable' | 'password' | 'open'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<Item[] | null>(null);
  const [crumbs, setCrumbs] = useState<{ id: string; name: string }[]>([]);
  const [viewer, setViewer] = useState<number | null>(null);
  /** A shared document open in the office editor (CLOUD-28). */
  const [editing, setEditing] = useState<Item | null>(null);
  const [office, setOffice] = useState<OfficeCapabilities | null>(null);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [dropping, setDropping] = useState(false);
  const seq = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);

  const open = useCallback(
    async (password?: string) => {
      const res = await call<{ expiresAt: string }>(`${base}/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(password ? { password } : {}),
      });
      if (res.status === 200) {
        setState('open');
        setError(null);
      } else if (res.status === 401) {
        setState('password');
        if (password) setError(res.title ?? 'Wrong password');
      } else {
        setState('unavailable');
      }
    },
    [base],
  );

  useEffect(() => {
    void (async () => {
      const res = await call<Info>(base);
      if (!res.data) {
        setState('unavailable');
        return;
      }
      setInfo(res.data);
      if (res.data.requiresPassword) setState('password');
      else await open();
    })();
  }, [base, open]);

  const load = useCallback(async () => {
    if (state !== 'open' || !info || info.scope === 'upload' || info.kind === 'album') return;
    const res = await call<Item[]>(`${base}/items${folder ? `?folder=${folder}` : ''}`);
    if (res.status === 401) return setState('password');
    if (!res.data) return setState('unavailable');
    setItems(res.data);
  }, [state, info, base, folder]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (state !== 'open' || !info || info.kind === 'album' || info.scope === 'upload') return;
    void call<OfficeCapabilities>(`${base}/office`).then((r) => setOffice(r.data));
  }, [state, info, base]);

  useEffect(() => {
    if (state !== 'open' || !folder) {
      setCrumbs([]);
      return;
    }
    void call<{ name: string; ancestors: { id: string; name: string }[] }>(
      `${base}/folders/${folder}`,
    ).then((r) =>
      setCrumbs(r.data ? [...r.data.ancestors, { id: folder, name: r.data.name }] : []),
    );
  }, [state, folder, base]);

  const sorted = useMemo(
    () =>
      [...(items ?? [])].sort((a, b) =>
        a.kind === b.kind
          ? a.name.localeCompare(b.name, undefined, { numeric: true })
          : a.kind === 'folder'
            ? -1
            : 1,
      ),
    [items],
  );
  const files = sorted.filter((i) => i.kind === 'file');
  const urlFor = useCallback(
    (n: FileNode, opts?: { inline?: boolean }) =>
      `${base}/content/${n.id}${opts?.inline ? '?inline=true' : ''}`,
    [base],
  );

  const go = (id: string | null) => router.push(id ? `${pathname}?folder=${id}` : pathname);

  function upload(list: File[]) {
    for (const file of list) {
      const id = ++seq.current;
      setUploads((u) => [...u, { id, name: file.name, loaded: 0, total: file.size }]);
      const xhr = new XMLHttpRequest();
      const qs = new URLSearchParams({ name: file.name });
      if (folder && info?.scope === 'edit') qs.set('folder', folder);
      xhr.open('PUT', `${base}/upload?${qs.toString()}`);
      xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
      xhr.upload.onprogress = (e) =>
        setUploads((u) => u.map((x) => (x.id === id ? { ...x, loaded: e.loaded } : x)));
      xhr.onload = () => {
        if (xhr.status === 201) {
          setUploads((u) =>
            u.map((x) => (x.id === id ? { ...x, done: true, loaded: x.total } : x)),
          );
          void load();
        } else {
          let title = `Upload failed (${xhr.status})`;
          try {
            title = (JSON.parse(xhr.responseText) as { title?: string }).title ?? title;
          } catch {
            // keep generic message
          }
          setUploads((u) => u.map((x) => (x.id === id ? { ...x, error: title } : x)));
        }
      };
      xhr.onerror = () =>
        setUploads((u) => u.map((x) => (x.id === id ? { ...x, error: 'Network error' } : x)));
      xhr.send(file);
    }
  }

  const canUpload = info?.scope === 'upload' || info?.scope === 'edit';
  const dropHandlers = canUpload
    ? {
        onDragOver: (e: DragEvent) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setDropping(true);
          }
        },
        onDragLeave: () => setDropping(false),
        onDrop: (e: DragEvent) => {
          e.preventDefault();
          setDropping(false);
          if (e.dataTransfer.files.length) upload([...e.dataTransfer.files]);
        },
      }
    : {};

  function submitPassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const pw = new FormData(e.currentTarget).get('password');
    void open(typeof pw === 'string' ? pw : '');
  }

  const topbar = (
    <header className="public-bar">
      <span className="brand" style={{ margin: 0 }}>
        <LogoMark size={18} /> Keepbox
      </span>
      {info && state === 'open' && info.scope !== 'upload' && (
        <a
          className="button secondary"
          href={info.kind === 'album' ? `${base}/album/archive` : `${base}/archive`}
          download
        >
          <Download size={16} /> Download all
        </a>
      )}
    </header>
  );

  if (state === 'loading') return <p className="empty-state">Loading…</p>;

  if (state === 'unavailable') {
    return (
      <main className="auth-page">
        <div className="card" style={{ textAlign: 'center' }}>
          <p className="brand" style={{ justifyContent: 'center' }}>
            <LogoMark size={18} /> Keepbox
          </p>
          <h1>Link unavailable</h1>
          <p className="lede" style={{ marginBottom: 0 }}>
            This link doesn’t exist, has expired or was turned off. Ask the person who shared it for
            a new one.
          </p>
        </div>
      </main>
    );
  }

  if (state === 'password') {
    return (
      <main className="auth-page">
        <div className="card">
          <p className="brand">
            <LogoMark size={18} /> Keepbox
          </p>
          <h1>
            <Lock size={20} style={{ verticalAlign: '-2px' }} /> {info?.name ?? 'Shared item'}
          </h1>
          <p className="lede">This share is password protected.</p>
          <form className="form" onSubmit={submitPassword}>
            <ErrorAlert message={error} />
            <div className="field">
              <label htmlFor="link-password">Password</label>
              <input
                id="link-password"
                name="password"
                type="password"
                autoComplete="off"
                required
                autoFocus
              />
            </div>
            <button type="submit" className="button">
              Open
            </button>
          </form>
        </div>
      </main>
    );
  }

  // A shared Photos album (CLOUD-26).
  if (info?.kind === 'album') {
    return (
      <div className="public-page">
        {topbar}
        <PublicAlbum
          base={base}
          onUnavailable={(status) => setState(status === 401 ? 'password' : 'unavailable')}
        />
      </div>
    );
  }

  // File drop: upload only, nothing visible.
  if (info?.scope === 'upload') {
    return (
      <div className="public-page">
        {topbar}
        <main className="content" {...dropHandlers}>
          <div className={`drop-card${dropping ? ' active' : ''}`}>
            <UploadCloud size={56} strokeWidth={1.3} />
            <h1>Send files to “{info.name}”</h1>
            <p className="lede">
              Your files go straight to the owner. You won’t see what else is in this folder.
            </p>
            <button type="button" className="button" onClick={() => fileInput.current?.click()}>
              <Upload size={16} /> Choose files
            </button>
            <p className="meta">or drop them here</p>
          </div>
        </main>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) upload([...e.target.files]);
            e.target.value = '';
          }}
        />
        <UploadPanel uploads={uploads} onClear={() => setUploads([])} />
      </div>
    );
  }

  return (
    <div className="public-page">
      {topbar}
      <main className="explorer" {...dropHandlers}>
        <div className="explorer-header">
          <div className="header-row">
            <ol className="crumbs" aria-label="Location">
              <li>
                {crumbs.length === 0 ? (
                  <span aria-current="page">{info?.name}</span>
                ) : (
                  <button type="button" onClick={() => go(null)}>
                    {info?.name}
                  </button>
                )}
              </li>
              {crumbs.map((c, i) => (
                <li key={c.id}>
                  <ChevronRight size={18} />
                  {i === crumbs.length - 1 ? (
                    <span aria-current="page">{c.name}</span>
                  ) : (
                    <button type="button" onClick={() => go(c.id)}>
                      {c.name}
                    </button>
                  )}
                </li>
              ))}
            </ol>
            <span className="grow" />
            {canUpload && (
              <button type="button" className="button" onClick={() => fileInput.current?.click()}>
                <Upload size={16} /> Upload
              </button>
            )}
          </div>
          {info?.expiresAt && (
            <p className="meta" style={{ margin: 0 }}>
              Available until{' '}
              {new Date(info.expiresAt).toLocaleDateString(undefined, { dateStyle: 'long' })}
            </p>
          )}
        </div>

        {items === null ? (
          <p className="empty-state">Loading…</p>
        ) : sorted.length === 0 ? (
          <div className="empty-state">
            <FolderOpen size={56} strokeWidth={1.2} />
            <h2>This folder is empty</h2>
          </div>
        ) : (
          <div className="grid" role="list" aria-label="Shared files">
            {sorted.map((item) => {
              const node = asNode(item);
              const kind = fileKind(node);
              return (
                <button
                  key={item.id}
                  type="button"
                  role="listitem"
                  className={`tile${item.kind === 'folder' ? ' folder' : ''}`}
                  title={item.name}
                  onClick={() =>
                    item.kind === 'folder'
                      ? go(item.id)
                      : opensInOffice(office, item.name)
                        ? setEditing(item)
                        : setViewer(files.findIndex((f) => f.id === item.id))
                  }
                >
                  <div className="thumb">
                    {item.kind === 'file' && isBrowserImage(node) ? (
                      <img src={urlFor(node, { inline: true })} alt="" loading="lazy" />
                    ) : (
                      <FileIcon kind={kind} size={item.kind === 'folder' ? 26 : 52} />
                    )}
                  </div>
                  <div className="caption">
                    {item.kind === 'file' && <FileIcon kind={kind} size={16} />}
                    <span className="name">{item.name}</span>
                    {item.kind === 'file' && <span className="meta">{formatSize(item.size)}</span>}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </main>

      {dropping && (
        <div className="drop-overlay" style={{ inset: 0 }}>
          Drop to upload
        </div>
      )}
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) upload([...e.target.files]);
          e.target.value = '';
        }}
      />
      {viewer !== null && files[viewer] && (
        <Viewer
          key="viewer"
          items={files.map(asNode)}
          index={viewer}
          onIndex={setViewer}
          onClose={() => setViewer(null)}
          urlFor={urlFor}
        />
      )}
      {editing && (
        <OfficeEditor
          name={editing.name}
          downloadUrl={`${base}/content/${editing.id}`}
          openSession={async () => {
            const r = await call<OfficeSession>(`${base}/office`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ nodeId: editing.id, lang: navigator.language }),
            });
            if (!r.data) throw new Error(r.title ?? 'This document can’t be opened');
            return r.data;
          }}
          onClose={() => {
            setEditing(null);
            void load();
          }}
        />
      )}
      <UploadPanel
        uploads={uploads}
        onClear={() => {
          setUploads([]);
          toast.show('Uploads cleared');
        }}
      />
    </div>
  );
}
