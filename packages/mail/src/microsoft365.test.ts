import { describe, expect, it } from 'vitest';
import { deliver, MICROSOFT, type MailConfig } from './mailer.ts';

/** Microsoft 365 through Graph (CLOUD-42), against a stand-in Microsoft. */
const config = (secret = `secret-${Math.random()}`): MailConfig => ({
  provider: 'microsoft365',
  fromName: 'Keepbox',
  fromAddress: 'cloud@contoso.com',
  settings: {
    tenantId: 'contoso.onmicrosoft.com',
    clientId: '11111111-2222-3333-4444-555555555555',
  },
  secret,
});
const message = { to: 'allen@example.com', subject: 'Hello', text: 'Plain', html: '<p>Rich</p>' };

interface Call {
  url: string;
  body: string;
  headers: Record<string, string>;
}

function fakeMicrosoft(answers: { token?: () => Response; send?: () => Response } = {}) {
  const calls: Call[] = [];
  const fetch = ((url: string | URL, init?: RequestInit) => {
    const raw = init?.body;
    const body =
      raw instanceof URLSearchParams ? raw.toString() : typeof raw === 'string' ? raw : '';
    calls.push({
      url: String(url),
      body,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    if (String(url).includes('/oauth2/v2.0/token'))
      return Promise.resolve(
        answers.token?.() ??
          Response.json({ access_token: 'app-token', expires_in: 3600, token_type: 'Bearer' }),
      );
    return Promise.resolve(answers.send?.() ?? new Response(null, { status: 202 }));
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

describe('Microsoft 365 (Graph)', () => {
  it('gets an app token, then sends as the mailbox', async () => {
    const ms = fakeMicrosoft();
    await deliver(config(), message, { fetch: ms.fetch });
    const [token, send] = ms.calls as [Call, Call];
    expect(token.url).toBe(`${MICROSOFT.login}/contoso.onmicrosoft.com/oauth2/v2.0/token`);
    expect(Object.fromEntries(new URLSearchParams(token.body))).toMatchObject({
      grant_type: 'client_credentials',
      client_id: '11111111-2222-3333-4444-555555555555',
      scope: `${MICROSOFT.graph}/.default`,
    });
    expect(send.url).toBe(`${MICROSOFT.graph}/v1.0/users/cloud%40contoso.com/sendMail`);
    expect(send.headers.authorization).toBe('Bearer app-token');
    expect(JSON.parse(send.body)).toEqual({
      message: {
        subject: 'Hello',
        body: { contentType: 'HTML', content: '<p>Rich</p>' },
        from: { emailAddress: { name: 'Keepbox', address: 'cloud@contoso.com' } },
        toRecipients: [{ emailAddress: { address: 'allen@example.com' } }],
      },
      saveToSentItems: false,
    });
  });

  it('reuses the token until it nearly expires', async () => {
    const ms = fakeMicrosoft();
    const same = config('the-same-secret');
    await deliver(same, message, { fetch: ms.fetch });
    await deliver(
      same,
      { to: message.to, subject: message.subject, text: message.text },
      { fetch: ms.fetch },
    );
    expect(ms.calls.filter((c) => c.url.includes('/token'))).toHaveLength(1);
    const last = JSON.parse(ms.calls.at(-1)!.body) as { message: { body: unknown } };
    expect(last.message.body).toEqual({ contentType: 'Text', content: 'Plain' });
  });

  it('explains what to fix when Microsoft says no', async () => {
    const badSecret = fakeMicrosoft({
      token: () =>
        Response.json(
          {
            error: 'invalid_client',
            error_description: 'AADSTS7000215: Invalid client secret provided.',
          },
          { status: 401 },
        ),
    });
    await expect(deliver(config(), message, { fetch: badSecret.fetch })).rejects.toThrow(
      /client ID and secret/,
    );
    const noPermission = fakeMicrosoft({
      send: () => Response.json({ error: { code: 'ErrorAccessDenied' } }, { status: 403 }),
    });
    await expect(deliver(config(), message, { fetch: noPermission.fetch })).rejects.toThrow(
      /Mail\.Send/,
    );
    const noMailbox = fakeMicrosoft({
      send: () => Response.json({ error: { code: 'ErrorInvalidUser' } }, { status: 404 }),
    });
    await expect(deliver(config(), message, { fetch: noMailbox.fetch })).rejects.toThrow(
      /no mailbox cloud@contoso\.com/,
    );
  });
});
