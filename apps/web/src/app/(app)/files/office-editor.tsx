'use client';

import { Download, FileText, LayoutTemplate, X } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Dialog } from '../../../components/ui';
import { api } from '../../../lib/api';

export interface OfficeSession {
  url: string;
  accessToken: string;
  accessTokenTtl: number;
  mode: 'edit' | 'view';
  name: string;
}

export interface OfficeCapabilities {
  enabled: boolean;
  edit: string[];
  view: string[];
}

const ext = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';

/** Whether a file opens in the office editor. */
export const opensInOffice = (caps: OfficeCapabilities | null, name: string) =>
  !!caps?.enabled && caps.view.includes(ext(name));

/** The office server's capabilities for the signed-in person (null until known). */
export function useOfficeCapabilities(url = '/office/capabilities') {
  const [caps, setCaps] = useState<OfficeCapabilities | null>(null);
  useEffect(() => {
    api<OfficeCapabilities>(url).then(setCaps, () =>
      setCaps({ enabled: false, edit: [], view: [] }),
    );
  }, [url]);
  return caps;
}

/**
 * A document open in the office server (CLOUD-28): full screen, under
 * Keepbox's own header. The access token is posted into the editor's frame
 * (never put in a URL), as WOPI requires. The editor's "close" returns here.
 */
export function OfficeEditor({
  openSession,
  name,
  downloadUrl,
  onClose,
}: {
  /** Starts the editing session (as the person, or through a share link). */
  openSession: () => Promise<OfficeSession>;
  name: string;
  downloadUrl?: string;
  onClose: () => void;
}) {
  const [session, setSession] = useState<OfficeSession | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const frameName = useRef(`office-${Math.random().toString(36).slice(2)}`);
  const opener = useRef(openSession);
  opener.current = openSession;

  useEffect(() => {
    opener.current().then(setSession, (err: Error) => setError(err.message));
  }, []);

  // Post the token into the frame once the form exists.
  useEffect(() => {
    if (session) form.current?.submit();
  }, [session]);

  // Messages from the editor (Collabora's and Microsoft's PostMessage API).
  useEffect(() => {
    if (!session) return;
    const origin = new URL(session.url).origin;
    const post = (MessageId: string, Values: Record<string, unknown> = {}) =>
      frame.current?.contentWindow?.postMessage(
        JSON.stringify({ MessageId, SendTime: Date.now(), Values }),
        origin,
      );
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== origin) return;
      let msg: { MessageId?: string; Values?: { Status?: string } };
      try {
        msg =
          typeof e.data === 'string' ? (JSON.parse(e.data) as typeof msg) : (e.data as typeof msg);
      } catch {
        return;
      }
      if (msg.MessageId === 'App_LoadingStatus') {
        if (msg.Values?.Status === 'Frame_Ready') post('Host_PostmessageReady');
        if (msg.Values?.Status === 'Document_Loaded') setLoaded(true);
      }
      if (msg.MessageId === 'UI_Close' || msg.MessageId === 'close') onClose();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [session, onClose]);

  return (
    <div className="office-editor" role="dialog" aria-modal="true" aria-label={name}>
      <div className="office-bar">
        <FileText size={18} aria-hidden="true" />
        <span className="title">{name}</span>
        {session?.mode === 'view' && <span className="chip small">View only</span>}
        <span className="grow" />
        {downloadUrl && (
          <a className="icon-btn" href={downloadUrl} download aria-label="Download">
            <Download size={18} />
          </a>
        )}
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
          <X size={20} />
        </button>
      </div>
      {error ? (
        <div className="office-message">
          <p>{error}</p>
          <button type="button" className="button secondary" onClick={onClose}>
            Close
          </button>
        </div>
      ) : (
        <>
          {!loaded && <div className="office-message meta">Opening {name}…</div>}
          {session && (
            <form ref={form} action={session.url} method="post" target={frameName.current} hidden>
              <input type="hidden" name="access_token" value={session.accessToken} />
              <input type="hidden" name="access_token_ttl" value={String(session.accessTokenTtl)} />
            </form>
          )}
          <iframe
            ref={frame}
            name={frameName.current}
            title={`Editor: ${name}`}
            className="office-frame"
            data-loaded={loaded || undefined}
            allow="clipboard-read; clipboard-write; fullscreen"
            onLoad={() => session && setTimeout(() => setLoaded(true), 4000)}
          />
        </>
      )}
    </div>
  );
}

/**
 * "From template…" (CLOUD-29): documents in a "Templates" folder at the top
 * of this library (or your own). Pick one and name the new document.
 */
export function TemplateDialog({
  spaceId,
  onClose,
  onPick,
}: {
  spaceId: string;
  onClose: () => void;
  onPick: (templateId: string, name: string) => void;
}) {
  const [templates, setTemplates] = useState<{ id: string; name: string }[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [name, setName] = useState('');
  useEffect(() => {
    api<{ id: string; name: string }[]>(`/office/templates?spaceId=${spaceId}`).then(
      setTemplates,
      () => setTemplates([]),
    );
  }, [spaceId]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (picked) onPick(picked, name.trim());
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="New from a template">
      {templates === null ? (
        <p className="meta">Loading…</p>
      ) : templates.length === 0 ? (
        <p className="meta">
          No templates yet. Put documents in a folder named “Templates” at the top of this library
          (or of My files), and they’ll be offered here.
        </p>
      ) : (
        <form className="form" onSubmit={submit}>
          <ul className="album-pick" aria-label="Templates">
            {templates.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  aria-pressed={picked === t.id}
                  className={picked === t.id ? 'picked' : undefined}
                  onClick={() => {
                    setPicked(t.id);
                    if (!name) setName(t.name.replace(/\.[^.]+$/, ''));
                  }}
                >
                  <LayoutTemplate size={18} />
                  <span className="grow">{t.name}</span>
                </button>
              </li>
            ))}
          </ul>
          <div className="field">
            <label htmlFor="template-name">Name</label>
            <input
              id="template-name"
              type="text"
              maxLength={200}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="actions">
            <button type="submit" className="button" disabled={!picked}>
              Create
            </button>
            <button type="button" className="button secondary" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
