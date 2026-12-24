import type { MAIL_PROVIDERS } from '@keepbox/db';
import { schema, withSystem, type Database } from '@keepbox/db';
import { openSecret } from '@keepbox/storage';
import { createHash } from 'node:crypto';
import nodemailer from 'nodemailer';
import type { Logger } from '@keepbox/logger';

export type MailProvider = (typeof MAIL_PROVIDERS)[number];

/** Non-secret settings per provider. */
export interface SmtpSettings {
  host: string;
  port: number;
  /** `tls` = implicit TLS (usually 465), `starttls` = upgrade (usually 587), `none` = plain (local relays only). */
  security: 'tls' | 'starttls' | 'none';
  username?: string | null;
}
export interface MailgunSettings {
  domain: string;
  region: 'us' | 'eu';
}

/**
 * Microsoft 365 through Microsoft Graph: an Entra ID app with the Mail.Send
 * application permission (limited to the sender mailbox by an application
 * access policy or RBAC for Applications). The secret is the client secret.
 */
export interface Microsoft365Settings {
  tenantId: string;
  clientId: string;
}

export interface MailConfig {
  provider: MailProvider;
  fromName: string;
  fromAddress: string;
  settings: Partial<SmtpSettings & MailgunSettings & Microsoft365Settings>;
  /** SMTP password or API key, in the clear (only ever in memory). */
  secret: string | null;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export const MAIL_SECRET_PURPOSE = 'mail';

const TIMEOUT_MS = 15_000;

const quoteName = (name: string) => `"${name.replace(/["\\\r\n]/g, '')}"`;

/** Readable failure text from an HTTP email API, without echoing anything secret. */
async function httpFailure(provider: string, res: Response) {
  const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
  return new Error(`${provider} answered HTTP ${res.status}${body ? `: ${body}` : ''}`);
}

/** Where Microsoft lives (tests point these elsewhere). */
export const MICROSOFT = {
  login: 'https://login.microsoftonline.com',
  graph: 'https://graph.microsoft.com',
};

/** App tokens, reused until shortly before they expire (keyed by tenant, app and secret). */
const microsoftTokens = new Map<string, { token: string; expires: number }>();

async function microsoftToken(
  s: Partial<Microsoft365Settings>,
  secret: string,
  doFetch: typeof fetch,
  signal: AbortSignal,
) {
  const key = createHash('sha256').update(`${s.tenantId}|${s.clientId}|${secret}`).digest('hex');
  const cached = microsoftTokens.get(key);
  if (cached && cached.expires > Date.now() + 60_000) return cached.token;
  const res = await doFetch(
    `${MICROSOFT.login}/${encodeURIComponent(s.tenantId ?? '')}/oauth2/v2.0/token`,
    {
      method: 'POST',
      signal,
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: s.clientId ?? '',
        client_secret: secret,
        scope: `${MICROSOFT.graph}/.default`,
      }),
    },
  );
  if (!res.ok) {
    const detail = (await res.json().catch(() => ({}))) as {
      error?: string;
      error_description?: string;
    };
    const why = (detail.error_description ?? '').split(/\r?\n/)[0]?.slice(0, 160);
    throw new Error(
      detail.error === 'invalid_client' || detail.error === 'unauthorized_client'
        ? `Microsoft refused the app’s credentials: check the client ID and secret (and that the secret hasn’t expired). ${why}`
        : detail.error === 'invalid_request' || res.status === 400
          ? `Microsoft didn’t accept the request: check the tenant ID. ${why}`
          : `Microsoft sign-in answered HTTP ${res.status}. ${why}`,
    );
  }
  const body = (await res.json()) as { access_token: string; expires_in: number };
  microsoftTokens.set(key, {
    token: body.access_token,
    expires: Date.now() + body.expires_in * 1000,
  });
  return body.access_token;
}

/**
 * Sends one message with a given configuration. SMTP goes through
 * nodemailer; the API providers are a single HTTPS request each
 * (Microsoft 365: a token, then Graph's sendMail).
 */
export async function deliver(
  config: MailConfig,
  msg: MailMessage,
  deps: { fetch?: typeof fetch } = {},
): Promise<void> {
  const doFetch = deps.fetch ?? fetch;
  const from = `${quoteName(config.fromName)} <${config.fromAddress}>`;
  const s = config.settings;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  switch (config.provider) {
    case 'smtp': {
      const transport = nodemailer.createTransport({
        host: s.host!,
        port: s.port!,
        secure: s.security === 'tls',
        requireTLS: s.security === 'starttls',
        ignoreTLS: s.security === 'none',
        ...(s.username && { auth: { user: s.username, pass: config.secret ?? '' } }),
        connectionTimeout: TIMEOUT_MS,
        greetingTimeout: TIMEOUT_MS,
        socketTimeout: TIMEOUT_MS,
      });
      try {
        await transport.sendMail({
          from,
          to: msg.to,
          subject: msg.subject,
          text: msg.text,
          ...(msg.html && { html: msg.html }),
        });
      } finally {
        transport.close();
      }
      return;
    }
    case 'postmark': {
      const res = await fetch('https://api.postmarkapp.com/email', {
        method: 'POST',
        signal,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-postmark-server-token': config.secret ?? '',
        },
        body: JSON.stringify({
          From: from,
          To: msg.to,
          Subject: msg.subject,
          TextBody: msg.text,
          ...(msg.html && { HtmlBody: msg.html }),
          MessageStream: 'outbound',
        }),
      });
      if (!res.ok) throw await httpFailure('Postmark', res);
      return;
    }
    case 'resend': {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal,
        headers: {
          authorization: `Bearer ${config.secret ?? ''}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to: [msg.to],
          subject: msg.subject,
          text: msg.text,
          ...(msg.html && { html: msg.html }),
        }),
      });
      if (!res.ok) throw await httpFailure('Resend', res);
      return;
    }
    case 'sendgrid': {
      const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        signal,
        headers: {
          authorization: `Bearer ${config.secret ?? ''}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: msg.to }] }],
          from: { email: config.fromAddress, name: config.fromName },
          subject: msg.subject,
          content: [
            { type: 'text/plain', value: msg.text },
            ...(msg.html ? [{ type: 'text/html', value: msg.html }] : []),
          ],
        }),
      });
      if (!res.ok) throw await httpFailure('SendGrid', res);
      return;
    }
    case 'microsoft365': {
      const token = await microsoftToken(s, config.secret ?? '', doFetch, signal);
      // Sent as the sender mailbox (the app must be allowed to send as it).
      const res = await doFetch(
        `${MICROSOFT.graph}/v1.0/users/${encodeURIComponent(config.fromAddress)}/sendMail`,
        {
          method: 'POST',
          signal,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            message: {
              subject: msg.subject,
              body: msg.html
                ? { contentType: 'HTML', content: msg.html }
                : { contentType: 'Text', content: msg.text },
              from: { emailAddress: { name: config.fromName, address: config.fromAddress } },
              toRecipients: [{ emailAddress: { address: msg.to } }],
            },
            // Automated messages don't need to fill the mailbox's Sent Items.
            saveToSentItems: false,
          }),
        },
      );
      if (res.status === 403)
        throw new Error(
          `Microsoft 365 won’t let the app send as ${config.fromAddress}: give it the Mail.Send application permission (with admin consent) and allow this mailbox.`,
        );
      if (res.status === 404)
        throw new Error(
          `Microsoft 365 has no mailbox ${config.fromAddress} in this tenant (the sender must be a real mailbox).`,
        );
      if (!res.ok) throw await httpFailure('Microsoft 365', res);
      return;
    }
    case 'mailgun': {
      const host = s.region === 'eu' ? 'api.eu.mailgun.net' : 'api.mailgun.net';
      const form = new URLSearchParams({ from, to: msg.to, subject: msg.subject, text: msg.text });
      if (msg.html) form.set('html', msg.html);
      const res = await fetch(`https://${host}/v3/${encodeURIComponent(s.domain ?? '')}/messages`, {
        method: 'POST',
        signal,
        headers: {
          authorization: `Basic ${Buffer.from(`api:${config.secret ?? ''}`).toString('base64')}`,
        },
        body: form,
      });
      if (!res.ok) throw await httpFailure('Mailgun', res);
      return;
    }
  }
}

/**
 * Outgoing email for the installation (CLOUD-42). Reads Admin → Email
 * settings (cached briefly, so changes made in another process show up
 * within seconds), opens the sealed secret only to send, and reports
 * whether anything was actually delivered.
 */
export class Mailer {
  readonly #db: Database;
  readonly #appSecret: string;
  readonly #log: Logger;
  readonly #transport: typeof deliver;
  #cache: { at: number; config: MailConfig | null } | null = null;

  /** `transport` replaces real delivery (tests capture messages with it). */
  constructor(
    db: Database,
    appSecret: string,
    log: Logger,
    options: { transport?: typeof deliver } = {},
  ) {
    this.#db = db;
    this.#appSecret = appSecret;
    this.#log = log;
    this.#transport = options.transport ?? deliver;
  }

  invalidate() {
    this.#cache = null;
  }

  async config(): Promise<MailConfig | null> {
    if (this.#cache && Date.now() - this.#cache.at < 15_000) return this.#cache.config;
    const [row] = await withSystem(this.#db, (tx) => tx.select().from(schema.mailer));
    const config: MailConfig | null = row
      ? {
          provider: row.provider,
          fromName: row.fromName,
          fromAddress: row.fromAddress,
          settings: row.settings,
          secret: row.secret ? openSecret(this.#appSecret, row.secret, MAIL_SECRET_PURPOSE) : null,
        }
      : null;
    this.#cache = { at: Date.now(), config };
    return config;
  }

  /** Sends if email is set up. Returns false (and logs) when it isn't. */
  async send(msg: MailMessage): Promise<boolean> {
    const config = await this.config();
    if (!config) {
      this.#log.warn(
        { to: msg.to, subject: msg.subject },
        'email not sent: no mail delivery is configured (Admin → Email)',
      );
      return false;
    }
    await this.#transport(config, msg);
    this.#log.info({ to: msg.to, subject: msg.subject, provider: config.provider }, 'email sent');
    return true;
  }
}

// ---- messages ----------------------------------------------------------------------

const escape = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

/** A plain, accessible HTML body that degrades well in every mail client. */
export function layout(
  instance: string,
  paragraphs: string[],
  action?: { label: string; url: string },
) {
  const body = paragraphs.map((p) => `<p style="margin:0 0 14px">${escape(p)}</p>`).join('');
  const button = action
    ? `<p style="margin:22px 0"><a href="${escape(action.url)}" style="background:#0f766e;color:#fff;padding:11px 18px;border-radius:8px;text-decoration:none;font-weight:600">${escape(action.label)}</a></p>
       <p style="margin:0 0 14px;color:#64748b;font-size:13px">Or paste this link into your browser:<br>${escape(action.url)}</p>`
    : '';
  return `<!doctype html><html><body style="margin:0;background:#f4f6f8;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a">
<div style="max-width:520px;margin:0 auto;padding:28px 20px"><div style="background:#fff;border-radius:12px;padding:26px 24px;border:1px solid #e2e8f0">
<p style="margin:0 0 18px;font-weight:800;letter-spacing:.06em;color:#0f766e">${escape(instance.toUpperCase())}</p>${body}${button}</div></div></body></html>`;
}

export const messages = {
  test(instance: string, to: string, by: string): MailMessage {
    const lines = [
      `This is a test email from ${instance}.`,
      `${by} sent it from Admin → Email to check that delivery works. No action is needed.`,
    ];
    return {
      to,
      subject: `Test email from ${instance}`,
      text: lines.join('\n\n'),
      html: layout(instance, lines),
    };
  },
  passwordReset(
    instance: string,
    to: { email: string; displayName: string },
    link: string,
  ): MailMessage {
    const lines = [
      `Hi ${to.displayName},`,
      `Someone (hopefully you) asked to reset the password for your ${instance} account. The link works once, for 30 minutes.`,
      `If you didn’t ask, ignore this email. Your password stays the same.`,
    ];
    return {
      to: to.email,
      subject: `Reset your ${instance} password`,
      text: `${lines.join('\n\n')}\n\n${link}`,
      html: layout(instance, lines, { label: 'Choose a new password', url: link }),
    };
  },
  appApproved(
    instance: string,
    to: { email: string; displayName: string },
    app: { clientName: string; ip: string | null; approvedFromIp: string | null; at: Date },
    sessionsUrl: string,
  ): MailMessage {
    const lines = [
      `Hi ${to.displayName},`,
      `An app was just signed in to your ${instance} account: “${app.clientName}”, approved on ${app.at.toUTCString()}.`,
      ...(app.ip
        ? [
            `The app asked from ${app.ip}${
              app.approvedFromIp && app.approvedFromIp !== app.ip
                ? `; it was approved from ${app.approvedFromIp}`
                : ''
            }.`,
          ]
        : []),
      `If this was you, there’s nothing to do. If it wasn’t, sign that app out now under Account → Security and change your password: someone may have sent you an approval link.`,
    ];
    return {
      to: to.email,
      subject: `An app was signed in to your ${instance} account`,
      text: `${lines.join('\n\n')}\n\n${sessionsUrl}`,
      html: layout(instance, lines, { label: 'Review signed-in apps', url: sessionsUrl }),
    };
  },
  invitation(
    instance: string,
    to: { email: string; displayName: string },
    link: string,
    by: string,
  ): MailMessage {
    const lines = [
      `Hi ${to.displayName},`,
      `${by} created an account for you on ${instance}, a private cloud for files, photos and documents.`,
      `Choose your password to get started. The link works once, for 3 days.`,
    ];
    return {
      to: to.email,
      subject: `You’re invited to ${instance}`,
      text: `${lines.join('\n\n')}\n\n${link}`,
      html: layout(instance, lines, { label: 'Set up your account', url: link }),
    };
  },
};
