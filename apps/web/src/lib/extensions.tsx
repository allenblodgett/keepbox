'use client';

import {
  SCOPES,
  type ExtensionContext,
  type ExtensionContribution,
  type ExtensionMessage,
  type Scope,
} from '@keepbox/contracts';
import { Puzzle, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useToast } from '../components/ui';
import { api } from './api';
import { useCurrentUser } from './current-user';

/** The minimum the host needs about an item. */
export interface ExtensionItem {
  id: string;
  name: string;
  kind: 'file' | 'folder';
  mimeType: string | null;
  size: number | null;
  spaceId: string;
  parentId: string | null;
}

let cache: Promise<ExtensionContribution[]> | null = null;

/** What enabled extensions add (CLOUD-55); loaded once per page. */
export function useExtensions(): ExtensionContribution[] {
  const [list, setList] = useState<ExtensionContribution[]>([]);
  useEffect(() => {
    cache ??= api<ExtensionContribution[]>('/auth/extensions').catch(() => {
      cache = null;
      return [];
    });
    void cache.then(setList);
  }, []);
  return list;
}

/** Does a contribution apply to these items? */
export function appliesTo(c: ExtensionContribution, items: ExtensionItem[]): boolean {
  if (items.length === 0 || (items.length > 1 && !c.multiple)) return false;
  return items.every((item) => {
    if (c.kind === 'fileHandler') {
      if (item.kind !== 'file') return false;
      const ext = /\.([a-z0-9]+)$/i.exec(item.name)?.[1]?.toLowerCase();
      return (
        (!!ext && c.extensions.includes(ext)) ||
        (!!item.mimeType && c.mimeTypes.includes(item.mimeType))
      );
    }
    return c.appliesTo === 'both' || (c.appliesTo === 'files') === (item.kind === 'file');
  });
}

const theme = (): 'light' | 'dark' =>
  window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

type Consent = { scopes: string[]; name: string; resolve: (ok: boolean) => void };

/**
 * An extension, sandboxed in a frame on its own origin. It talks to Keepbox
 * only through messages (SDK v1): it gets its context, asks for tokens
 * (the person approves once), and can close the view, toast or refresh.
 */
export function ExtensionFrame({
  contribution,
  items,
  onClose,
  onRefresh,
  className,
}: {
  contribution: ExtensionContribution;
  items: ExtensionItem[];
  onClose?: () => void;
  onRefresh?: () => void;
  className?: string;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const me = useCurrentUser();
  const toast = useToast();
  const [consent, setConsent] = useState<Consent | null>(null);
  // Latest values for the long-lived message listener.
  const latest = useRef({ items, onClose, onRefresh, me });
  latest.current = { items, onClose, onRefresh, me };

  useEffect(() => {
    const { origin, extensionId } = contribution;
    const send = (message: object) =>
      frame.current?.contentWindow?.postMessage({ cloud: 1, ...message }, origin);
    const askConsent = (scopes: string[], name: string) =>
      new Promise<boolean>((resolve) => setConsent({ scopes, name, resolve }));

    const token = async () => {
      const res = await api<
        | { consentRequired: true; scopes: string[]; name: string }
        | { consentRequired: false; accessToken: string; expiresAt: string }
      >(`/auth/extensions/${extensionId}/token`, { method: 'POST' });
      if (!res.consentRequired) return { accessToken: res.accessToken, expiresAt: res.expiresAt };
      if (!(await askConsent(res.scopes, res.name))) throw new Error('consent_denied');
      const granted = await api<{ accessToken: string; expiresAt: string }>(
        `/auth/extensions/${extensionId}/consent`,
        { method: 'POST' },
      );
      return { accessToken: granted.accessToken, expiresAt: granted.expiresAt };
    };

    const onMessage = (event: MessageEvent) => {
      // Only this frame, and only from the extension's own origin.
      if (event.source !== frame.current?.contentWindow || event.origin !== origin) return;
      const m = event.data as ExtensionMessage;
      if (!m || m.cloud !== 1) return;
      const { items: current, onClose: close, onRefresh: refresh, me: user } = latest.current;
      if (m.type === 'ready') {
        const context: ExtensionContext = {
          extension: { id: extensionId, name: contribution.extensionName },
          contribution: { kind: contribution.kind, id: contribution.id },
          items: current.map(({ id, name, kind, mimeType, size, spaceId, parentId }) => ({
            id,
            name,
            kind,
            mimeType,
            size,
            spaceId,
            parentId,
          })),
          user: { id: user?.id ?? '', name: user?.displayName ?? '' },
          theme: theme(),
          apiBaseUrl: `${window.location.origin}/api/v1`,
          sdkVersion: 1,
        };
        send({ type: 'context', context });
        return;
      }
      if (m.type !== 'request') return;
      const reply = (result?: unknown, error?: string) =>
        send({ type: 'response', id: m.id, ...(error ? { error } : { result: result ?? null }) });
      switch (m.method) {
        case 'getToken':
          token().then(
            (t) => reply(t),
            (err: Error) => reply(undefined, err.message),
          );
          break;
        case 'close':
          close?.();
          reply();
          break;
        case 'toast': {
          const raw = (m.params as { message?: unknown } | undefined)?.message;
          const text = typeof raw === 'string' ? raw.slice(0, 200) : '';
          if (text) toast.show(`${contribution.extensionName}: ${text}`);
          reply();
          break;
        }
        case 'refresh':
          refresh?.();
          reply();
          break;
        default:
          reply(undefined, 'unknown_method');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [contribution, toast]);

  const answer = (ok: boolean) => {
    consent?.resolve(ok);
    setConsent(null);
  };

  return (
    <div className={`extension-frame ${className ?? ''}`}>
      <iframe
        ref={frame}
        src={contribution.url}
        title={`${contribution.extensionName}: ${contribution.title}`}
        // Its own origin (never Keepbox's, checked on install): scripts, forms and its
        // own storage; no top navigation, no access to Keepbox's page or cookies.
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads"
        referrerPolicy="no-referrer"
        allow="clipboard-write"
      />
      {consent && (
        <div className="extension-consent" role="dialog" aria-label={`Allow ${consent.name}?`}>
          <div className="client-app">
            <div className="app-avatar" aria-hidden>
              <Puzzle size={20} />
            </div>
            <div>
              <strong>{consent.name}</strong>
              <span>wants to use your account</span>
            </div>
          </div>
          {consent.scopes.length ? (
            <ul className="consent-scopes">
              {consent.scopes.map((s) => (
                <li key={s}>{SCOPES[s as Scope] ?? s}</li>
              ))}
            </ul>
          ) : (
            <p className="meta">It only needs to know who you are.</p>
          )}
          <p className="meta">
            Installed by your administrator, running from {new URL(contribution.origin).host}. You
            can disconnect it anytime under Security settings.
          </p>
          <div className="actions">
            <button type="button" className="button secondary" onClick={() => answer(false)}>
              Don’t allow
            </button>
            <button type="button" className="button" onClick={() => answer(true)}>
              Allow
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** "Open with…": the extension full screen, with Keepbox's bar on top. */
export function ExtensionView({
  contribution,
  items,
  onClose,
  onRefresh,
}: {
  contribution: ExtensionContribution;
  items: ExtensionItem[];
  onClose: () => void;
  onRefresh?: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div
      className="extension-view"
      role="dialog"
      aria-label={`${contribution.title}: ${items[0]?.name ?? ''}`}
    >
      <header>
        <Puzzle size={18} aria-hidden />
        <strong>{items.length === 1 ? items[0]!.name : `${items.length} items`}</strong>
        <span className="meta">
          {contribution.title === contribution.extensionName
            ? contribution.title
            : `${contribution.title} · ${contribution.extensionName}`}
        </span>
        <span className="grow" />
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      <ExtensionFrame
        contribution={contribution}
        items={items}
        onClose={onClose}
        {...(onRefresh && { onRefresh })}
      />
    </div>
  );
}
