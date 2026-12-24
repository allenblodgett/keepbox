'use client';

import { Bot, Check, Copy } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { relativeTime } from '../../../../components/comments';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';

interface Grant {
  id: string;
  appName: string;
  appUri: string | null;
  registration: 'admin' | 'dynamic';
  scopes: string[];
  resource: 'api' | 'mcp';
  createdAt: string;
  lastUsedAt: string | null;
}

/** Account → Security → Connected apps (CLOUD-56). */
export function ConnectedApps() {
  const toast = useToast();
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [mcpUrl, setMcpUrl] = useState('');
  useEffect(() => setMcpUrl(`${window.location.origin}/mcp`), []);
  const load = useCallback(
    () => api<Grant[]>('/auth/oauth/grants').then(setGrants, (err: Error) => setError(err.message)),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="section" aria-labelledby="apps-heading">
      <h2 id="apps-heading">Connected apps</h2>
      <p className="meta">Apps and AI assistants you’ve allowed to use your account.</p>
      <div className="link-created" aria-label="Connect an AI assistant">
        <Bot size={18} />
        <input
          type="text"
          readOnly
          value={mcpUrl}
          aria-label="MCP server address"
          onFocus={(e) => e.currentTarget.select()}
        />
        <button
          type="button"
          className="button secondary"
          onClick={() => void navigator.clipboard?.writeText(mcpUrl).then(() => setCopied(true))}
        >
          {copied ? <Check size={16} /> : <Copy size={16} />} {copied ? 'Copied' : 'Copy'}
        </button>
        <p className="meta" style={{ gridColumn: '1 / -1', margin: 0 }}>
          To connect an AI assistant such as Claude, add this address as a custom connector (MCP
          server). It will ask you to sign in here and choose what it may do.
        </p>
      </div>
      <ErrorAlert message={error} />
      {grants?.length === 0 && <p className="meta">None yet.</p>}
      <ul className="row-list">
        {grants?.map((g) => (
          <li key={g.id} aria-label={g.appName}>
            <div>
              <div>
                {g.appName}
                {g.resource === 'mcp' && <span className="badge">AI assistant</span>}
                {g.registration === 'dynamic' && <span className="badge">Self-registered</span>}
              </div>
              <div className="meta">
                {g.scopes.join(', ')} · connected {relativeTime(g.createdAt)}
                {g.lastUsedAt && ` · last used ${relativeTime(g.lastUsedAt)}`}
              </div>
            </div>
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                void api(`/auth/oauth/grants/${g.id}`, { method: 'DELETE' }).then(
                  () => {
                    toast.show(`Disconnected ${g.appName}`);
                    void load();
                  },
                  (err: Error) => setError(err.message),
                )
              }
            >
              Disconnect
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
