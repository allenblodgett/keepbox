import { createHash, randomBytes } from 'node:crypto';
import { schema, withSystem } from '@keepbox/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  randomIp,
  type Harness,
} from '../../../test/harness.ts';

/** OAuth 2.1 for apps and MCP clients (CLOUD-56). */
let h: Harness;
let admin: { token: string; id: string };
let me: { token: string; id: string; space: string };
const REDIRECT = 'https://app.example.test/callback';

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

/** What other sites' apps do: form posts from anywhere. */
const form = (url: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  h.app.inject({
    method: 'POST',
    url: `/api/v1${url}`,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://app.example.test',
      'x-forwarded-for': randomIp(),
      ...headers,
    },
    payload: new URLSearchParams(body).toString(),
  });

async function register(extra: Record<string, unknown> = {}) {
  const res = await h.app.inject({
    method: 'POST',
    url: '/api/v1/oauth/register',
    headers: { origin: 'https://claude.example.test', 'x-forwarded-for': randomIp() },
    payload: {
      client_name: 'Test MCP client',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
      ...extra,
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ client_id: string; client_secret?: string }>();
}

/** The person clicks Allow on the consent screen; returns the code. */
async function authorize(
  clientId: string,
  opts: { scope?: string; scopes?: string[]; resource?: string; redirect?: string } = {},
) {
  const { verifier, challenge } = pkce();
  const params = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: opts.redirect ?? REDIRECT,
    state: 'xyz',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...(opts.scope && { scope: opts.scope }),
    ...(opts.resource && { resource: opts.resource }),
  };
  const res = await call(h, 'POST', '/auth/oauth/decide', {
    token: me.token,
    body: { params, approve: true, ...(opts.scopes && { scopes: opts.scopes }) },
  });
  expect(res.statusCode, res.body).toBe(200);
  const url = new URL(res.json<{ redirectTo: string }>().redirectTo);
  expect(url.searchParams.get('state')).toBe('xyz');
  expect(url.searchParams.get('iss')).toBe('http://cloud.test');
  return { code: url.searchParams.get('code')!, verifier, redirect: params.redirect_uri };
}

async function exchange(
  clientId: string,
  a: { code: string; verifier: string; redirect: string },
  extra: Record<string, string> = {},
) {
  return form('/oauth/token', {
    grant_type: 'authorization_code',
    client_id: clientId,
    code: a.code,
    code_verifier: a.verifier,
    redirect_uri: a.redirect,
    ...extra,
  });
}
type Tokens = { access_token: string; refresh_token: string; scope: string; expires_in: number };

beforeAll(async () => {
  h = await createHarness();
  const a = await createAdmin(h);
  admin = { token: a.token, id: a.user.id };
  const { email, id } = await createUser(h, admin.token, 'Olive');
  const auth = await login(h, email);
  const spaces = (await call(h, 'GET', '/spaces', { token: auth.token })).json<
    { id: string; kind: string }[]
  >();
  me = { token: auth.token, id, space: spaces.find((s) => s.kind === 'personal')!.id };
  // An installation that finished setup has its settings row.
  await withSystem(h.db.db, (tx) =>
    tx.insert(schema.instance).values({ name: 'Test' }).onConflictDoNothing(),
  );
});
afterAll(() => h.close());

describe('discovery and registration', () => {
  it('publishes RFC 8414 metadata', async () => {
    const res = await h.app.inject({
      method: 'GET',
      url: '/.well-known/oauth-authorization-server',
    });
    const meta = res.json<Record<string, unknown>>();
    expect(meta).toMatchObject({
      issuer: 'http://cloud.test',
      authorization_endpoint: 'http://cloud.test/oauth/authorize',
      token_endpoint: 'http://cloud.test/api/v1/oauth/token',
      registration_endpoint: 'http://cloud.test/api/v1/oauth/register',
      code_challenge_methods_supported: ['S256'],
    });
    expect(meta.scopes_supported).not.toContain('admin');
  });

  it('lets apps register themselves, with safe redirect addresses only, unless an administrator turns it off', async () => {
    const bad = async (uri: string) =>
      (
        await h.app.inject({
          method: 'POST',
          url: '/api/v1/oauth/register',
          headers: { 'x-forwarded-for': randomIp() },
          payload: { client_name: 'x', redirect_uris: [uri] },
        })
      ).json<{ error: string }>().error;
    expect(await bad('http://evil.example/cb')).toBe('invalid_redirect_uri');
    expect(await bad('javascript:alert(1)')).toBe('invalid_redirect_uri');
    expect(await bad('https://ok.example/cb#frag')).toBe('invalid_redirect_uri');
    await register({ redirect_uris: ['http://127.0.0.1:33418/cb', 'com.example.app:/oauth'] });

    await call(h, 'PUT', '/admin/oauth/settings', {
      token: admin.token,
      body: { dynamicRegistration: false },
    });
    const off = await h.app.inject({
      method: 'POST',
      url: '/api/v1/oauth/register',
      headers: { 'x-forwarded-for': randomIp() },
      payload: { redirect_uris: [REDIRECT] },
    });
    expect(off.statusCode).toBe(403);
    const meta = (
      await h.app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })
    ).json<object>();
    expect(meta).not.toHaveProperty('registration_endpoint');
    await call(h, 'PUT', '/admin/oauth/settings', {
      token: admin.token,
      body: { dynamicRegistration: true },
    });
  });
});

describe('the authorization code flow', () => {
  it('issues scoped tokens through consent and PKCE, and they reach only what was allowed', async () => {
    const { client_id } = await register();
    const describeRes = await call(h, 'POST', '/auth/oauth/describe', {
      token: me.token,
      body: {
        response_type: 'code',
        client_id,
        redirect_uri: REDIRECT,
        scope: 'files:read files:write photos:read',
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256',
      },
    });
    expect(describeRes.json()).toMatchObject({
      client: {
        name: 'Test MCP client',
        registration: 'dynamic',
        redirectHost: 'app.example.test',
      },
      resource: 'api',
      redirectError: null,
    });

    // Olive unticks files:write on the consent screen.
    const a = await authorize(client_id, {
      scope: 'files:read files:write photos:read',
      scopes: ['files:read', 'photos:read'],
    });
    const res = await exchange(client_id, a);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['access-control-allow-origin']).toBe('*');
    const t = res.json<Tokens>();
    expect(t.access_token).toMatch(/^cloud_oat_/);
    expect(t.refresh_token).toMatch(/^cloud_ort_/);
    expect(t.scope).toBe('files:read photos:read');

    expect(
      (await call(h, 'GET', `/files?spaceId=${me.space}`, { token: t.access_token })).statusCode,
    ).toBe(200);
    expect(
      (
        await call(h, 'POST', '/files/folders', {
          token: t.access_token,
          body: { spaceId: me.space, name: 'x' },
        })
      ).statusCode,
    ).toBe(403);
    // Apps can't manage the account.
    expect((await call(h, 'GET', '/auth/tokens', { token: t.access_token })).statusCode).toBe(403);
    expect(
      (
        await call(h, 'POST', '/auth/oauth/decide', {
          token: t.access_token,
          body: { params: {}, approve: true },
        })
      ).statusCode,
    ).toBe(403);
    // It shows under connected apps, not under signed-in devices.
    const grants = (await call(h, 'GET', '/auth/oauth/grants', { token: me.token })).json<
      { appName: string; scopes: string[] }[]
    >();
    expect(grants.find((g) => g.appName === 'Test MCP client')?.scopes).toEqual([
      'files:read',
      'photos:read',
    ]);
    const sessions = (await call(h, 'GET', '/auth/sessions', { token: me.token })).json<
      { kind: string }[]
    >();
    expect(sessions.some((s) => s.kind === 'oauth')).toBe(false);
  });

  it('refuses wrong verifiers, reused codes and unregistered redirects', async () => {
    const { client_id } = await register();
    const a = await authorize(client_id);
    const wrong = await exchange(client_id, { ...a, verifier: pkce().verifier });
    expect(wrong.json<{ error: string }>().error).toBe('invalid_grant');

    const b = await authorize(client_id);
    const first = await exchange(client_id, b);
    expect(first.statusCode).toBe(200);
    const stolen = first.json<Tokens>();
    // Using a code twice ends everything it produced.
    expect((await exchange(client_id, b)).json<{ error: string }>().error).toBe('invalid_grant');
    expect((await call(h, 'GET', '/auth/session', { token: stolen.access_token })).statusCode).toBe(
      401,
    );

    const other = await register();
    expect(
      (await exchange(other.client_id, await authorize(client_id))).json<{ error: string }>().error,
    ).toBe('invalid_grant');

    const mismatch = await call(h, 'POST', '/auth/oauth/describe', {
      token: me.token,
      body: {
        response_type: 'code',
        client_id,
        redirect_uri: 'https://evil.example/cb',
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256',
      },
    });
    expect(mismatch.statusCode).toBe(400);
    const noPkce = await call(h, 'POST', '/auth/oauth/describe', {
      token: me.token,
      body: { response_type: 'code', client_id, redirect_uri: REDIRECT },
    });
    expect(
      new URL(noPkce.json<{ redirectError: string }>().redirectError).searchParams.get('error'),
    ).toBe('invalid_request');
  });

  it('accepts any port on a loopback redirect (desktop apps)', async () => {
    const { client_id } = await register({ redirect_uris: ['http://127.0.0.1/callback'] });
    const a = await authorize(client_id, { redirect: 'http://127.0.0.1:51234/callback' });
    expect((await exchange(client_id, a)).statusCode).toBe(200);
  });

  it('refuses a person’s denial and the admin scope', async () => {
    const { client_id } = await register();
    const { challenge } = pkce();
    const params = {
      response_type: 'code',
      client_id,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    };
    const denied = await call(h, 'POST', '/auth/oauth/decide', {
      token: me.token,
      body: { params, approve: false },
    });
    expect(
      new URL(denied.json<{ redirectTo: string }>().redirectTo).searchParams.get('error'),
    ).toBe('access_denied');
    const adminScope = await call(h, 'POST', '/auth/oauth/describe', {
      token: me.token,
      body: { ...params, scope: 'admin' },
    });
    expect(
      new URL(adminScope.json<{ redirectError: string }>().redirectError).searchParams.get('error'),
    ).toBe('invalid_scope');
  });
});

describe('refresh, revocation and disconnecting', () => {
  it('rotates refresh tokens and treats a replay as theft', async () => {
    const { client_id } = await register();
    const t1 = (
      await exchange(client_id, await authorize(client_id, { scope: 'files:read' }))
    ).json<Tokens>();
    const r2 = await form('/oauth/token', {
      grant_type: 'refresh_token',
      client_id,
      refresh_token: t1.refresh_token,
    });
    expect(r2.statusCode, r2.body).toBe(200);
    const t2 = r2.json<Tokens>();
    expect(t2.refresh_token).not.toBe(t1.refresh_token);
    expect((await call(h, 'GET', '/auth/session', { token: t2.access_token })).statusCode).toBe(
      200,
    );

    const replay = await form('/oauth/token', {
      grant_type: 'refresh_token',
      client_id,
      refresh_token: t1.refresh_token,
    });
    expect(replay.json<{ error: string }>().error).toBe('invalid_grant');
    expect((await call(h, 'GET', '/auth/session', { token: t2.access_token })).statusCode).toBe(
      401,
    );
    const after = await form('/oauth/token', {
      grant_type: 'refresh_token',
      client_id,
      refresh_token: t2.refresh_token,
    });
    expect(after.json<{ error: string }>().error).toBe('invalid_grant');
  });

  it('ends access when the person disconnects the app, or the app revokes its token', async () => {
    const { client_id } = await register();
    const t = (await exchange(client_id, await authorize(client_id))).json<Tokens>();
    const grants = (await call(h, 'GET', '/auth/oauth/grants', { token: me.token })).json<
      { id: string; lastUsedAt: string }[]
    >();
    const grant = grants[0]!;
    expect(
      (await call(h, 'DELETE', `/auth/oauth/grants/${grant.id}`, { token: me.token })).statusCode,
    ).toBe(204);
    expect((await call(h, 'GET', '/auth/session', { token: t.access_token })).statusCode).toBe(401);
    expect(
      (
        await form('/oauth/token', {
          grant_type: 'refresh_token',
          client_id,
          refresh_token: t.refresh_token,
        })
      ).json<{ error: string }>().error,
    ).toBe('invalid_grant');

    const u = (await exchange(client_id, await authorize(client_id))).json<Tokens>();
    expect((await form('/oauth/revoke', { client_id, token: u.refresh_token })).statusCode).toBe(
      200,
    );
    expect((await call(h, 'GET', '/auth/session', { token: u.access_token })).statusCode).toBe(401);
  });

  it('binds tokens to the MCP server when asked (RFC 8707)', async () => {
    const { client_id } = await register();
    const a = await authorize(client_id, { resource: 'http://cloud.test/mcp' });
    const t = (await exchange(client_id, a, { resource: 'http://cloud.test/mcp' })).json<Tokens>();
    expect(
      (await call(h, 'GET', `/files?spaceId=${me.space}`, { token: t.access_token })).statusCode,
    ).toBe(403);
    const bad = await call(h, 'POST', '/auth/oauth/describe', {
      token: me.token,
      body: {
        response_type: 'code',
        client_id,
        redirect_uri: REDIRECT,
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256',
        resource: 'https://elsewhere.example/',
      },
    });
    expect(
      new URL(bad.json<{ redirectError: string }>().redirectError).searchParams.get('error'),
    ).toBe('invalid_target');
  });
});

describe('administrator-registered apps', () => {
  it('need their secret, and turning one off ends its access', async () => {
    const created = await call(h, 'POST', '/admin/oauth/clients', {
      token: admin.token,
      body: { name: 'Backup service', redirectUris: [REDIRECT], confidential: true },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { clientId, clientSecret } = created.json<{ clientId: string; clientSecret: string }>();
    const a = await authorize(clientId);
    expect((await exchange(clientId, a)).statusCode).toBe(401);
    const b = await authorize(clientId);
    const basic = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
    const ok = await exchange(clientId, b, {});
    expect(ok.statusCode).toBe(401);
    const c = await authorize(clientId);
    const res = await form(
      '/oauth/token',
      {
        grant_type: 'authorization_code',
        code: c.code,
        code_verifier: c.verifier,
        redirect_uri: c.redirect,
      },
      { authorization: basic },
    );
    expect(res.statusCode, res.body).toBe(200);
    const t = res.json<Tokens>();

    const list = (await call(h, 'GET', '/admin/oauth/clients', { token: admin.token })).json<
      { id: string; clientId: string; registration: string }[]
    >();
    const row = list.find((x) => x.clientId === clientId)!;
    expect(row.registration).toBe('admin');
    await call(h, 'PATCH', `/admin/oauth/clients/${row.id}`, {
      token: admin.token,
      body: { disabled: true },
    });
    expect((await call(h, 'GET', '/auth/session', { token: t.access_token })).statusCode).toBe(401);
    expect((await call(h, 'GET', '/admin/oauth/clients', { token: me.token })).statusCode).toBe(
      403,
    );
  });

  it('are disconnected by a password reset (account recovery)', async () => {
    const { email } = await createUser(h, admin.token, 'Reset');
    const session = await login(h, email);
    const saved = me;
    me = { ...me, token: session.token };
    const { client_id } = await register();
    const t = (await exchange(client_id, await authorize(client_id))).json<Tokens>();
    me = saved;
    await call(h, 'POST', '/auth/password-reset/request', { body: { email } });
    await new Promise((r) => setTimeout(r, 20));
    const link = h.resetLinks.filter((l) => l.email === email).at(-1)!.link;
    const token = new URL(link).hash.replace('#token=', '');
    const ok = await call(h, 'POST', '/auth/password-reset/confirm', {
      body: { token, newPassword: 'reset passphrase two' },
    });
    expect(ok.statusCode).toBe(204);
    const refreshed = await form('/oauth/token', {
      grant_type: 'refresh_token',
      client_id,
      refresh_token: t.refresh_token,
    });
    expect(refreshed.json<{ error: string }>().error).toBe('invalid_grant');
  });
});
