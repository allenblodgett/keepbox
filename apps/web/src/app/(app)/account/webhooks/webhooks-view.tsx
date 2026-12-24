'use client';

import { CircleAlert, CircleCheck, Plus, RotateCw, Send, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { OneTimeSecret } from '../../../../components/one-time-secret';
import { useToast } from '../../../../components/ui';
import { api, formText } from '../../../../lib/api';
import { useCurrentUser } from '../../../../lib/current-user';
import { relativeTime } from '../../../../components/comments';

interface Webhook {
  id: string;
  name: string;
  url: string;
  events: string[];
  enabled: boolean;
  allowPrivate: boolean;
  disabledReason: string | null;
  lastDeliveryAt: string | null;
}
interface Delivery {
  id: string;
  eventType: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  createdAt: string;
  nextAttemptAt: string;
}

/** Account → Webhooks (CLOUD-53): tell other services when things change. */
export function WebhooksView() {
  const me = useCurrentUser();
  const toast = useToast();
  const [hooks, setHooks] = useState<Webhook[] | null>(null);
  const [catalog, setCatalog] = useState<{ type: string; description: string }[]>([]);
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<{ id: string; value: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(true);
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const load = useCallback(
    () => api<Webhook[]>('/webhooks').then(setHooks, (err: Error) => setError(err.message)),
    [],
  );
  useEffect(() => {
    void load();
    api<{ type: string; description: string }[]>('/webhooks/events').then(
      (c) => setCatalog(c.filter((e) => e.type !== 'ping')),
      () => {},
    );
  }, [load]);
  const loadDeliveries = useCallback(
    (id: string) =>
      api<Delivery[]>(`/webhooks/${id}/deliveries`).then(setDeliveries, () => setDeliveries([])),
    [],
  );
  useEffect(() => {
    if (!open) return;
    void loadDeliveries(open);
    // Deliveries go out within seconds: keep the log current while it's open.
    const t = setInterval(() => void loadDeliveries(open), 3000);
    return () => clearInterval(t);
  }, [open, loadDeliveries]);

  const create = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    api<{ webhook: Webhook; secret: string }>('/webhooks', {
      body: {
        name: formText(form, 'name'),
        url: formText(form, 'url'),
        events: all ? [] : [...picked],
        allowPrivate: form.get('allowPrivate') === 'on',
      },
    }).then(
      (r) => {
        setAdding(false);
        setSecret({ id: r.webhook.id, value: r.secret });
        setError(null);
        void load();
      },
      (err: Error) => setError(err.message),
    );
  };

  const act = (p: Promise<unknown>, message: string) =>
    p.then(
      () => {
        toast.show(message);
        void load();
        if (open) void loadDeliveries(open);
      },
      (err: Error) => setError(err.message),
    );

  return (
    <>
      <section className="section" aria-labelledby="webhooks-heading">
        <h2 id="webhooks-heading">Your webhooks</h2>
        <p className="meta">
          Keepbox sends a signed request to your address when something happens to files you can see:
          uploads, changes, shares, comments, new photos. Signatures follow the Standard Webhooks
          format, so its libraries can check them.
        </p>
        <ErrorAlert message={error} />
        {hooks?.length === 0 && !adding && <p className="meta">No webhooks yet.</p>}
        <ul className="webhook-list">
          {hooks?.map((w) => (
            <li key={w.id} className="settings-section" aria-label={w.name}>
              <div className="header-row">
                {w.enabled ? (
                  <CircleCheck size={18} color="var(--accent)" />
                ) : (
                  <CircleAlert size={18} color="var(--danger)" />
                )}
                <strong>{w.name}</strong>
                <span className="grow" />
                <button
                  type="button"
                  className="button ghost small"
                  onClick={() =>
                    void act(api(`/webhooks/${w.id}/ping`, { method: 'POST' }), 'Test event queued')
                  }
                >
                  <Send size={14} /> Send test
                </button>
                <button
                  type="button"
                  className="button ghost small"
                  onClick={() =>
                    void api<{ secret: string }>(`/webhooks/${w.id}/secret`, {
                      method: 'POST',
                    }).then(
                      (r) => setSecret({ id: w.id, value: r.secret }),
                      (err: Error) => setError(err.message),
                    )
                  }
                >
                  <RotateCw size={14} /> New secret
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Delete ${w.name}`}
                  onClick={() =>
                    void act(api(`/webhooks/${w.id}`, { method: 'DELETE' }), `Deleted “${w.name}”`)
                  }
                >
                  <Trash2 size={16} />
                </button>
              </div>
              <p className="meta webhook-url">{w.url}</p>
              <p className="meta">
                {w.events.length ? w.events.join(', ') : 'All events'}
                {w.allowPrivate && ' · may reach private networks'}
                {w.lastDeliveryAt && ` · last delivery ${relativeTime(w.lastDeliveryAt)}`}
              </p>
              {!w.enabled && (
                <div className="alert error" role="status">
                  {w.disabledReason ?? 'Turned off.'}{' '}
                  <button
                    type="button"
                    className="link-button"
                    onClick={() =>
                      void act(
                        api(`/webhooks/${w.id}`, {
                          method: 'PUT',
                          body: {
                            name: w.name,
                            url: w.url,
                            events: w.events,
                            allowPrivate: w.allowPrivate,
                            enabled: true,
                          },
                        }),
                        'Turned back on',
                      )
                    }
                  >
                    Turn back on
                  </button>
                </div>
              )}
              {secret?.id === w.id && (
                <OneTimeSecret
                  label="Signing secret"
                  value={secret.value}
                  note="Copy it into your receiver now: it won’t be shown again."
                />
              )}
              <details
                open={open === w.id}
                onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open ? w.id : null)}
              >
                <summary>Recent deliveries</summary>
                {open === w.id && (
                  <table className="delivery-table">
                    <tbody>
                      {deliveries.length === 0 && (
                        <tr>
                          <td className="meta">Nothing sent yet.</td>
                        </tr>
                      )}
                      {deliveries.map((d) => (
                        <tr key={d.id}>
                          <td>{d.eventType}</td>
                          <td className={`delivery-${d.status}`}>
                            {d.status === 'delivered'
                              ? `Delivered (${d.lastStatus ?? ''})`
                              : d.status === 'failed'
                                ? 'Gave up'
                                : d.attempts
                                  ? `Retrying (attempt ${d.attempts + 1})`
                                  : 'Waiting'}
                            {d.lastError && <small>{d.lastError}</small>}
                          </td>
                          <td className="meta">{relativeTime(d.createdAt)}</td>
                          <td>
                            <button
                              type="button"
                              className="button ghost small"
                              onClick={() =>
                                void act(
                                  api(`/webhooks/${w.id}/deliveries/${d.id}/redeliver`, {
                                    method: 'POST',
                                  }),
                                  'Sending again',
                                )
                              }
                            >
                              Redeliver
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </details>
            </li>
          ))}
        </ul>

        {adding ? (
          <form className="form settings-section" onSubmit={create} aria-label="New webhook">
            <div className="field">
              <label htmlFor="wh-name">Name</label>
              <input id="wh-name" name="name" required maxLength={100} placeholder="n8n workflow" />
            </div>
            <div className="field">
              <label htmlFor="wh-url">Address</label>
              <input
                id="wh-url"
                name="url"
                required
                placeholder="https://automation.example.com/webhook/…"
              />
            </div>
            <fieldset className="radio-list">
              <legend className="label">Events</legend>
              <label className="checkbox-option">
                <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
                <span>
                  <strong>Everything</strong>
                </span>
              </label>
              {!all &&
                catalog.map((ev) => (
                  <label key={ev.type} className="checkbox-option">
                    <input
                      type="checkbox"
                      checked={picked.has(ev.type)}
                      onChange={(e) =>
                        setPicked((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(ev.type);
                          else next.delete(ev.type);
                          return next;
                        })
                      }
                    />
                    <span>
                      <strong>{ev.type}</strong>
                      <small>{ev.description}</small>
                    </span>
                  </label>
                ))}
            </fieldset>
            {me?.isAdmin && (
              <label className="checkbox-option">
                <input type="checkbox" name="allowPrivate" />
                <span>
                  <strong>Allow private networks</strong>
                  <small>
                    For receivers on your own network (a LAN n8n or Home Assistant). Plain http is
                    then allowed too.
                  </small>
                </span>
              </label>
            )}
            <div className="actions">
              <button type="button" className="button secondary" onClick={() => setAdding(false)}>
                Cancel
              </button>
              <button type="submit" className="button">
                Create webhook
              </button>
            </div>
          </form>
        ) : (
          <button type="button" className="button secondary" onClick={() => setAdding(true)}>
            <Plus size={16} /> Add a webhook
          </button>
        )}
      </section>
    </>
  );
}
