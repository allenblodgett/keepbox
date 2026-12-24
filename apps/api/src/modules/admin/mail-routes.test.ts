import { randomUUID } from 'node:crypto';
import { schema, withSystem } from '@keepbox/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, createAdmin, createHarness, type Harness } from '../../../test/harness.ts';

// Mailpit (brew install mailpit) catches mail locally: SMTP on 1025, API on 8025.
const MAILPIT = 'http://127.0.0.1:8025';
const haveMailpit = await fetch(`${MAILPIT}/api/v1/info`)
  .then((r) => r.ok)
  .catch(() => false);

let h: Harness;
let admin: string;

const smtp = (extra: Record<string, unknown> = {}) => ({
  provider: 'smtp',
  fromName: 'Test Cloud',
  fromAddress: 'cloud@example.test',
  smtp: { host: '127.0.0.1', port: 1025, security: 'none' },
  ...extra,
});

async function inbox(to: string) {
  for (let i = 0; i < 20; i++) {
    const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`);
    const { messages } = (await res.json()) as { messages: { ID: string; Subject: string }[] };
    if (messages.length) return messages;
    await new Promise((r) => setTimeout(r, 100));
  }
  return [];
}

beforeAll(async () => {
  h = await createHarness();
  admin = (await createAdmin(h)).token;
});
afterAll(async () => {
  await withSystem(h.db.db, (tx) => tx.delete(schema.mailer));
  await h.close();
});

describe('Admin → Email', () => {
  it('starts switched off, and invitations need it', async () => {
    await withSystem(h.db.db, (tx) => tx.delete(schema.mailer));
    expect((await call(h, 'GET', '/admin/mail', { token: admin })).json()).toMatchObject({
      configured: false,
    });
    const res = await call(h, 'POST', '/admin/users', {
      token: admin,
      body: {
        email: `inv-${randomUUID().slice(0, 6)}@example.test`,
        displayName: 'Invitee',
        invite: true,
      },
    });
    expect(res.statusCode).toBe(409);
  });

  it('validates what each provider needs', async () => {
    const noKey = await call(h, 'PUT', '/admin/mail', {
      token: admin,
      body: { provider: 'postmark', fromName: 'X', fromAddress: 'x@example.test' },
    });
    expect(noKey.statusCode).toBe(400);
    const noHost = await call(h, 'PUT', '/admin/mail', {
      token: admin,
      body: { provider: 'smtp', fromName: 'X', fromAddress: 'x@example.test' },
    });
    expect(noHost.statusCode).toBe(400);
  });

  it('takes Microsoft 365 (Graph) settings: tenant, app and a sealed client secret', async () => {
    const base = {
      provider: 'microsoft365',
      fromName: 'Keepbox',
      fromAddress: 'cloud@contoso.example',
    };
    const missing = await call(h, 'PUT', '/admin/mail', {
      token: admin,
      body: { ...base, secret: 's' },
    });
    expect(missing.json<{ title: string }>().title).toMatch(/tenant ID/);
    const badClient = await call(h, 'PUT', '/admin/mail', {
      token: admin,
      body: {
        ...base,
        microsoft365: { tenantId: 'contoso.onmicrosoft.com', clientId: 'not-a-guid' },
        secret: 's',
      },
    });
    expect(badClient.statusCode).toBe(400);
    const app = {
      tenantId: 'contoso.onmicrosoft.com',
      clientId: '11111111-2222-3333-4444-555555555555',
    };
    const noSecret = await call(h, 'PUT', '/admin/mail', {
      token: admin,
      body: { ...base, microsoft365: app },
    });
    expect(noSecret.json<{ title: string }>().title).toBe('Enter the client secret');
    const saved = await call(h, 'PUT', '/admin/mail', {
      token: admin,
      body: { ...base, microsoft365: app, secret: 'client-secret' },
    });
    expect(saved.statusCode, saved.body).toBe(204);
    const settings = (await call(h, 'GET', '/admin/mail', { token: admin })).json<
      Record<string, unknown>
    >();
    expect(settings).toMatchObject({
      provider: 'microsoft365',
      microsoft365: app,
      hasSecret: true,
    });
    expect(JSON.stringify(settings)).not.toContain('client-secret');
  });

  it('keeps API keys write-only and sealed', async () => {
    const key = `pm-${randomUUID()}`;
    expect(
      (
        await call(h, 'PUT', '/admin/mail', {
          token: admin,
          body: { provider: 'postmark', fromName: 'X', fromAddress: 'x@example.test', secret: key },
        })
      ).statusCode,
    ).toBe(204);
    const view = await call(h, 'GET', '/admin/mail', { token: admin });
    expect(view.json()).toMatchObject({ configured: true, provider: 'postmark', hasSecret: true });
    expect(view.body).not.toContain(key);
    const [row] = await withSystem(h.db.db, (tx) => tx.select().from(schema.mailer));
    expect(row!.secret).not.toContain(key);
  });

  it.skipIf(!haveMailpit)('sends a real test email over SMTP and records the result', async () => {
    expect((await call(h, 'PUT', '/admin/mail', { token: admin, body: smtp() })).statusCode).toBe(
      204,
    );
    const to = `test-${randomUUID().slice(0, 8)}@example.test`;
    const res = (await call(h, 'POST', '/admin/mail/test', { token: admin, body: { to } })).json<{
      ok: boolean;
    }>();
    expect(res.ok).toBe(true);
    const got = await inbox(to);
    expect(got[0]?.Subject).toBe('Test email from Test Cloud');
    expect((await call(h, 'GET', '/admin/mail', { token: admin })).json()).toMatchObject({
      lastTest: { ok: true },
    });
  });

  it.skipIf(!haveMailpit)('reports failures in plain words without saving anything', async () => {
    const res = (
      await call(h, 'POST', '/admin/mail/test', {
        token: admin,
        body: {
          to: 'x@example.test',
          settings: smtp({ smtp: { host: '127.0.0.1', port: 1, security: 'none' } }),
        },
      })
    ).json<{ ok: boolean; error: string }>();
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/ECONNREFUSED|connect/i);
  });

  it.skipIf(!haveMailpit)('invites people by email instead of handing out a password', async () => {
    await call(h, 'PUT', '/admin/mail', { token: admin, body: smtp() });
    const email = `invitee-${randomUUID().slice(0, 8)}@example.test`;
    const res = await call(h, 'POST', '/admin/users', {
      token: admin,
      body: { email, displayName: 'Invitee', invite: true },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      invited: true,
      temporaryPassword: null,
      mustChangePassword: false,
    });
    const [invite] = h.invitations.filter((i) => i.email === email);
    expect(invite!.link).toMatch(/\/reset-password#token=/);
    // The link sets the password (it's a one-time password-setup token).
    const token = invite!.link.split('#token=')[1]!;
    expect(
      (
        await call(h, 'POST', '/auth/password-reset/confirm', {
          body: { token, newPassword: 'a brand new passphrase' },
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await call(h, 'POST', '/auth/login', {
          body: { email, password: 'a brand new passphrase' },
        })
      ).statusCode,
    ).toBe(200);
  });
});
