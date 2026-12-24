'use client';

import { CircleAlert, CircleCheck, Mail, Send } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { ConfirmDialog } from '../../files/dialogs';

type Provider = 'smtp' | 'microsoft365' | 'postmark' | 'resend' | 'sendgrid' | 'mailgun';

interface MailSettings {
  configured: boolean;
  provider: Provider | null;
  fromName: string | null;
  fromAddress: string | null;
  smtp: { host: string; port: number; security: string; username: string | null } | null;
  mailgun: { domain: string; region: string } | null;
  microsoft365?: { tenantId: string; clientId: string } | null;
  hasSecret: boolean;
  lastTest: { at: string; ok: boolean; error: string | null } | null;
}

const PROVIDERS: { id: Provider; label: string; secretLabel: string; hint: string }[] = [
  {
    id: 'smtp',
    label: 'SMTP server',
    secretLabel: 'Password',
    hint: 'Any mail server or relay: your provider, Google Workspace, Fastmail, a local Postfix… (for Microsoft 365, use the Microsoft 365 option).',
  },
  {
    id: 'microsoft365',
    label: 'Microsoft 365',
    secretLabel: 'Client secret',
    hint: 'Sends through Microsoft Graph as the sender mailbox, with an app registered in your Microsoft Entra ID.',
  },
  {
    id: 'postmark',
    label: 'Postmark',
    secretLabel: 'Server API token',
    hint: 'Use a Server API token. The sender address must be a verified sender signature or domain.',
  },
  {
    id: 'resend',
    label: 'Resend',
    secretLabel: 'API key',
    hint: 'Create an API key with sending access. The sender’s domain must be verified in Resend.',
  },
  {
    id: 'sendgrid',
    label: 'SendGrid',
    secretLabel: 'API key',
    hint: 'Create an API key with “Mail Send” permission. Use a verified sender or authenticated domain.',
  },
  {
    id: 'mailgun',
    label: 'Mailgun',
    secretLabel: 'API key',
    hint: 'Use a sending API key for your Mailgun domain.',
  },
];

const PORTS = { tls: 465, starttls: 587, none: 25 } as const;

/** Admin → Email (CLOUD-42): how the installation sends invitations and password resets. */
export function EmailAdmin() {
  const toast = useToast();
  const [saved, setSaved] = useState<MailSettings | null>(null);
  const [provider, setProvider] = useState<Provider>('smtp');
  const [fromName, setFromName] = useState('Keepbox');
  const [fromAddress, setFromAddress] = useState('');
  const [host, setHost] = useState('');
  const [security, setSecurity] = useState<'tls' | 'starttls' | 'none'>('starttls');
  const [port, setPort] = useState('587');
  const [username, setUsername] = useState('');
  const [domain, setDomain] = useState('');
  const [region, setRegion] = useState<'us' | 'eu'>('us');
  const [tenantId, setTenantId] = useState('');
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [testTo, setTestTo] = useState('');
  const [result, setResult] = useState<{ ok: boolean; ms: number; error: string | null } | null>(
    null,
  );
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);

  const load = useCallback(async () => {
    try {
      const s = await api<MailSettings>('/admin/mail');
      setSaved(s);
      if (s.configured) {
        setProvider(s.provider!);
        setFromName(s.fromName ?? '');
        setFromAddress(s.fromAddress ?? '');
        if (s.smtp) {
          setHost(s.smtp.host);
          setPort(String(s.smtp.port));
          setSecurity(s.smtp.security as typeof security);
          setUsername(s.smtp.username ?? '');
        }
        if (s.mailgun) {
          setDomain(s.mailgun.domain);
          setRegion(s.mailgun.region as typeof region);
        }
        if (s.microsoft365) {
          setTenantId(s.microsoft365.tenantId);
          setClientId(s.microsoft365.clientId);
        }
      }
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    api<{ user: { email: string } }>('/auth/session').then(
      (r) => setTestTo(r.user.email),
      () => {},
    );
  }, [load]);

  const preset = PROVIDERS.find((p) => p.id === provider)!;
  const keepSecret = saved?.configured && saved.provider === provider && saved.hasSecret;

  const body = () => ({
    provider,
    fromName: fromName.trim(),
    fromAddress: fromAddress.trim(),
    ...(provider === 'smtp' && {
      smtp: { host: host.trim(), port: Number(port), security, username: username.trim() || null },
    }),
    ...(provider === 'mailgun' && { mailgun: { domain: domain.trim(), region } }),
    ...(provider === 'microsoft365' && {
      microsoft365: { tenantId: tenantId.trim(), clientId: clientId.trim() },
    }),
    ...(secret && { secret }),
  });

  function save(e: FormEvent) {
    e.preventDefault();
    setBusy('save');
    setError(null);
    api('/admin/mail', { method: 'PUT', body: body() })
      .then(() => {
        setSecret('');
        toast.show('Email settings saved');
        return load();
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(null));
  }

  function test() {
    setBusy('test');
    setError(null);
    setResult(null);
    api<{ ok: boolean; ms: number; error: string | null }>('/admin/mail/test', {
      body: { to: testTo.trim(), settings: body() },
    })
      .then(setResult)
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(null));
  }

  return (
    <main className="explorer admin-page settings-page">
      <div className="explorer-header">
        <h1 className="page-title">Email</h1>
        <p className="meta" style={{ margin: 0 }}>
          Keepbox sends invitations and password-reset links by email. Until this is set up, people
          can only get a temporary password from an administrator.
        </p>
      </div>
      <ErrorAlert message={error} />

      {saved && (
        <div className={`status-banner ${saved.configured ? 'ok' : 'off'}`} role="status">
          {saved.configured ? <CircleCheck size={18} /> : <Mail size={18} />}
          <span className="grow">
            {saved.configured
              ? `Sending through ${PROVIDERS.find((p) => p.id === saved.provider)?.label} as ${saved.fromAddress}.`
              : 'Email is off.'}
            {saved.lastTest && (
              <small>
                Last test {new Date(saved.lastTest.at).toLocaleString()}:{' '}
                {saved.lastTest.ok ? 'delivered' : `failed (${saved.lastTest.error})`}
              </small>
            )}
          </span>
          {saved.configured && (
            <button type="button" className="button ghost" onClick={() => setConfirmOff(true)}>
              Turn off
            </button>
          )}
        </div>
      )}

      <form className="settings-section form" onSubmit={save}>
        <fieldset className="scopes provider-choice">
          <legend className="section-title">Send with</legend>
          {PROVIDERS.map((p) => (
            <label key={p.id}>
              <input
                type="radio"
                name="provider"
                checked={provider === p.id}
                onChange={() => {
                  setProvider(p.id);
                  setResult(null);
                }}
              />
              {p.label}
            </label>
          ))}
        </fieldset>
        <p className="meta hint-box">{preset.hint}</p>

        <div className="two-col">
          <div className="field">
            <label htmlFor="from-name">Sender name</label>
            <input
              id="from-name"
              type="text"
              required
              maxLength={100}
              value={fromName}
              onChange={(e) => setFromName(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="from-address">Sender address</label>
            <input
              id="from-address"
              type="email"
              required
              placeholder="cloud@example.com"
              value={fromAddress}
              onChange={(e) => setFromAddress(e.target.value)}
            />
          </div>
        </div>

        {provider === 'smtp' && (
          <>
            <div className="smtp-grid">
              <div className="field">
                <label htmlFor="smtp-host">Server</label>
                <input
                  id="smtp-host"
                  type="text"
                  required
                  placeholder="smtp.example.com"
                  autoComplete="off"
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="smtp-security">Security</label>
                <select
                  id="smtp-security"
                  className="select"
                  value={security}
                  onChange={(e) => {
                    const v = e.target.value as typeof security;
                    if (Object.values(PORTS).map(String).includes(port)) setPort(String(PORTS[v]));
                    setSecurity(v);
                  }}
                >
                  <option value="starttls">STARTTLS (usually 587)</option>
                  <option value="tls">TLS (usually 465)</option>
                  <option value="none">None (local relays only)</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="smtp-port">Port</label>
                <input
                  id="smtp-port"
                  type="number"
                  required
                  min={1}
                  max={65535}
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                />
              </div>
            </div>
            <div className="field">
              <label htmlFor="smtp-user">
                Username (leave blank if the server doesn’t need sign-in)
              </label>
              <input
                id="smtp-user"
                type="text"
                autoComplete="off"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>
          </>
        )}
        {provider === 'microsoft365' && (
          <>
            <div className="two-col">
              <div className="field">
                <label htmlFor="ms-tenant">Directory (tenant) ID</label>
                <input
                  id="ms-tenant"
                  type="text"
                  required
                  autoComplete="off"
                  placeholder="contoso.onmicrosoft.com or its ID"
                  value={tenantId}
                  onChange={(e) => setTenantId(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="ms-client">Application (client) ID</label>
                <input
                  id="ms-client"
                  type="text"
                  required
                  autoComplete="off"
                  placeholder="00000000-0000-0000-0000-000000000000"
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                />
              </div>
            </div>
            <details className="setup-steps">
              <summary>How to set it up in Microsoft Entra ID</summary>
              <ol>
                <li>
                  In the Entra admin center, go to App registrations → New registration (single
                  tenant, no redirect address).
                </li>
                <li>
                  API permissions → Add a permission → Microsoft Graph → Application permissions →{' '}
                  <code>Mail.Send</code>, then Grant admin consent.
                </li>
                <li>Certificates &amp; secrets → New client secret; copy its value here.</li>
                <li>
                  Limit the app to the sender mailbox (otherwise it may send as anyone), with an
                  Exchange application access policy or RBAC for Applications.
                </li>
                <li>
                  Use that mailbox (a shared mailbox works) as the sender address above, then send a
                  test.
                </li>
              </ol>
            </details>
          </>
        )}
        {provider === 'mailgun' && (
          <div className="two-col">
            <div className="field">
              <label htmlFor="mg-domain">Sending domain</label>
              <input
                id="mg-domain"
                type="text"
                required
                placeholder="mg.example.com"
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="mg-region">Region</label>
              <select
                id="mg-region"
                className="select"
                value={region}
                onChange={(e) => setRegion(e.target.value as typeof region)}
              >
                <option value="us">US</option>
                <option value="eu">EU</option>
              </select>
            </div>
          </div>
        )}
        {(provider !== 'smtp' || username.trim()) && (
          <div className="field">
            <label htmlFor="mail-secret">{preset.secretLabel}</label>
            <input
              id="mail-secret"
              type="password"
              autoComplete="new-password"
              required={!keepSecret}
              placeholder={keepSecret ? 'Saved (leave blank to keep it)' : ''}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
          </div>
        )}

        <div className="test-row">
          <div className="field grow">
            <label htmlFor="test-to">Send a test email to</label>
            <input
              id="test-to"
              type="email"
              value={testTo}
              onChange={(e) => setTestTo(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="button secondary"
            disabled={busy !== null || !testTo.trim()}
            onClick={test}
          >
            <Send size={16} /> {busy === 'test' ? 'Sending…' : 'Send test'}
          </button>
        </div>
        {result && (
          <div className={`status-banner ${result.ok ? 'ok' : 'failed'}`} role="status">
            {result.ok ? <CircleCheck size={18} /> : <CircleAlert size={18} />}
            <span className="grow">
              {result.ok
                ? `Sent in ${result.ms} ms. Check ${testTo}’s inbox (and spam folder).`
                : `Couldn’t send: ${result.error}`}
            </span>
          </div>
        )}

        <p className="meta" style={{ margin: 0 }}>
          Passwords and keys are encrypted before they’re stored and are never shown again.
        </p>
        <div className="actions">
          <button type="submit" className="button" disabled={busy !== null}>
            {busy === 'save' ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>

      <ConfirmDialog
        open={confirmOff}
        title="Turn email off?"
        body="Invitations and password-reset emails stop. People who forget their password will need an administrator to reset it."
        confirmLabel="Turn off"
        onClose={() => setConfirmOff(false)}
        onConfirm={() => {
          setConfirmOff(false);
          api('/admin/mail', { method: 'DELETE' })
            .then(() => {
              toast.show('Email turned off');
              return load();
            })
            .catch((err: Error) => setError(err.message));
        }}
      />
    </main>
  );
}
