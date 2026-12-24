import { schema, withSystem } from '@keepbox/db';
import { eq } from 'drizzle-orm';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  PASSWORD,
  randomIp,
  type Harness,
} from '../../../test/harness.ts';
import { emailVerified, safeReturnTo } from './sso.ts';

/**
 * Single sign-on (CLOUD-15) against the development Keycloak (dev/keycloak),
 * driven like a browser would. Skipped when Keycloak isn't running.
 */
const ISSUER = process.env.SSO_TEST_ISSUER ?? 'http://localhost:8080/realms/cloud';
const IDP_PASSWORD = 'sso-test-password'; // dev/keycloak fixture, test data only
const keycloak = await fetch(`${ISSUER}/.well-known/openid-configuration`)
  .then((r) => r.ok)
  .catch(() => false);

let h: Harness;
let adminToken: string;
let providerId: string;

const cookieValue = (setCookie: string | string[] | undefined, name = 'cloud_session') => {
  const all = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  return new RegExp(`(?:^|\\n)${name}=([^;]*)`).exec(all.join('\n'))?.[1] ?? null;
};
/** The cookie that ties a sign-in to the browser that started it. */
const binding = (res: { headers: Record<string, unknown> }) =>
  cookieValue(res.headers['set-cookie'] as string[] | string | undefined, 'keepbox_sso');

/** Signs in at Keycloak as `username` (a fresh browser each time) and returns where it sends us back. */
async function idpLogin(authUrl: string, username: string): Promise<URL> {
  const jar = new Map<string, string>();
  const remember = (res: Response) => {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair!.indexOf('=');
      jar.set(pair!.slice(0, i), pair!.slice(i + 1));
    }
  };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const page = await fetch(authUrl, { redirect: 'manual', headers: { cookie: cookie() } });
  remember(page);
  const html = await page.text();
  const action = /<form[^>]+id="kc-form-login"[^>]+action="([^"]+)"/.exec(html)?.[1];
  if (!action) throw new Error(`no Keycloak login form (status ${page.status})`);
  const res = await fetch(action.replace(/&amp;/g, '&'), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookie() },
    body: new URLSearchParams({ username, password: IDP_PASSWORD, credentialId: '' }),
  });
  const location = res.headers.get('location');
  if (res.status !== 302 || !location) throw new Error(`Keycloak login failed (${res.status})`);
  return new URL(location);
}

/** The whole round trip: start, sign in at the provider, come back. */
async function signIn(username: string, returnTo?: string) {
  const ip = randomIp();
  const start = await h.app.inject({
    method: 'GET',
    url: `/api/v1/auth/sso/keycloak/start${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ''}`,
    headers: { 'x-forwarded-for': ip },
  });
  expect(start.statusCode).toBe(302);
  const back = await idpLogin(start.headers.location as string, username);
  const res = await h.app.inject({
    method: 'GET',
    url: `${back.pathname}${back.search}`,
    headers: { 'x-forwarded-for': ip },
    cookies: { keepbox_sso: binding(start)! },
  });
  return {
    status: res.statusCode,
    location: res.headers.location as string,
    token: cookieValue(res.headers['set-cookie']),
    callbackPath: `${back.pathname}${back.search}`,
  };
}

const provider = (changes: Record<string, unknown> = {}) => ({
  slug: 'keycloak',
  name: 'Company SSO',
  issuer: ISSUER,
  clientId: 'cloud',
  clientSecret: 'dev-only-cloud-client-secret',
  allowedDomains: ['sso.test'],
  groupSync: 'create',
  adminGroup: 'cloud-admins',
  ...changes,
});
const update = (changes: Record<string, unknown>) =>
  call(h, 'PUT', `/admin/sso/providers/${providerId}`, {
    token: adminToken,
    body: { ...provider(changes), clientSecret: undefined },
  });

const me = async (token: string) =>
  (await call(h, 'GET', '/auth/session', { cookie: token })).json<{
    user: { id: string; email: string; displayName: string; isAdmin: boolean };
  }>().user;

describe('return addresses', () => {
  it('only allows paths on this site', () => {
    expect(safeReturnTo('/photos?x=1')).toBe('/photos?x=1');
    expect(safeReturnTo('//evil.example/')).toBe('/files');
    expect(safeReturnTo('https://evil.example/')).toBe('/files');
    expect(safeReturnTo('/\\evil.example')).toBe('/files');
    expect(safeReturnTo(undefined)).toBe('/files');
  });

  it('refuses tricks browsers turn into another site', () => {
    // Browsers drop tabs and newlines from URLs: `/\t/evil.example` becomes `//evil.example`.
    for (const bad of [
      '/%09/evil.example',
      '/\t/evil.example',
      '/\n/evil.example',
      '/%0a/evil.example',
      '/%5Cevil.example',
      '/%2F/evil.example',
      '/%2f%2fevil.example',
      '/./\\evil.example',
      '/.//evil.example',
      '/%E0%A4%A', // a broken escape
      'javascript:alert(1)',
      ' /files',
    ])
      expect(safeReturnTo(bad), bad).toBe('/files');
    expect(safeReturnTo('/login/client?flow=abc&x=%20y#top')).toBe(
      '/login/client?flow=abc&x=%20y#top',
    );
    expect(safeReturnTo('/a/../photos')).toBe('/photos');
  });
});

describe('sign-ins finish only in the browser that started them', () => {
  let hh: Harness;
  let idp: Server;
  let alice: { token: string; id: string };
  let bob: { token: string };

  beforeAll(async () => {
    // Just enough of a provider for discovery; sign-ins come back refused (error=access_denied).
    idp = createServer((req, res) => {
      const issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
      res.setHeader('content-type', 'application/json');
      if (req.url === '/.well-known/openid-configuration')
        return res.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/auth`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
            response_types_supported: ['code'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256'],
          }),
        );
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve));
    hh = await createHarness();
    const admin = await createAdmin(hh);
    const created = await call(hh, 'POST', '/admin/sso/providers', {
      token: admin.token,
      body: {
        slug: 'fake',
        name: 'Fake',
        issuer: `http://127.0.0.1:${(idp.address() as AddressInfo).port}`,
        clientId: 'keepbox',
        clientSecret: null,
      },
    });
    expect(created.json<{ lastCheckError: string | null }>().lastCheckError).toBeNull();
    const a = await createUser(hh, admin.token, 'alice');
    alice = { token: (await login(hh, a.email)).token, id: a.id };
    const b = await createUser(hh, admin.token, 'bob');
    bob = { token: (await login(hh, b.email)).token };
  });
  afterAll(async () => {
    await hh?.close();
    idp?.close();
  });

  const startSignIn = async () => {
    const res = await hh.app.inject({ method: 'GET', url: '/api/v1/auth/sso/fake/start' });
    expect(res.statusCode).toBe(302);
    return {
      state: new URL(res.headers.location as string).searchParams.get('state')!,
      cookie: binding(res),
      setCookie: [res.headers['set-cookie']].flat().join('\n'),
    };
  };
  const callback = (state: string, cookies: Record<string, string>) =>
    hh.app.inject({
      method: 'GET',
      url: `/api/v1/auth/sso/fake/callback?error=access_denied&state=${state}`,
      cookies,
    });

  it('sets a short-lived, HttpOnly, SameSite=Lax cookie for the sign-in routes only', async () => {
    const s = await startSignIn();
    expect(s.cookie).toBe(s.state);
    for (const part of ['Max-Age=600', 'Path=/api/v1/auth/sso/', 'HttpOnly', 'SameSite=Lax'])
      expect(s.setCookie).toContain(part);
  });

  it('refuses a callback from a browser that didn’t start the sign-in (login CSRF)', async () => {
    const attacker = await startSignIn();
    // The attacker's link, opened in someone else's browser: no cookie, or their own.
    const victim = await startSignIn();
    for (const cookies of [{}, { keepbox_sso: victim.cookie! }]) {
      const res = await callback(attacker.state, cookies);
      expect(res.headers.location).toBe('http://cloud.test/sign-in?sso_error=expired');
    }
    // The browser that started it gets through (here, to the provider's refusal).
    const own = await callback(attacker.state, { keepbox_sso: attacker.cookie! });
    expect(own.headers.location).toBe('http://cloud.test/sign-in?sso_error=denied');
    expect(binding(own)).toBe(''); // used up
  });

  it('keeps sign-ins started in two tabs apart', async () => {
    const one = await startSignIn();
    const two = await hh.app.inject({
      method: 'GET',
      url: '/api/v1/auth/sso/fake/start',
      cookies: { keepbox_sso: one.cookie! },
    });
    const twoState = new URL(two.headers.location as string).searchParams.get('state')!;
    const both = binding(two)!;
    expect(both.split('.')).toEqual([twoState, one.state]);
    const res = await callback(one.state, { keepbox_sso: both });
    expect(res.headers.location).toBe('http://cloud.test/sign-in?sso_error=denied');
    expect(binding(res)).toBe(twoState);
  });

  it('links a provider account only to the person who asked, signed in in that browser', async () => {
    const link = async () => {
      const res = await call(hh, 'POST', '/auth/sso/fake/link', { cookie: alice.token });
      expect(res.statusCode).toBe(200);
      return {
        state: new URL(res.json<{ url: string }>().url).searchParams.get('state')!,
        cookie: binding(res)!,
      };
    };
    // Sent to someone else (signed in as Bob, or not at all): refused, even with the cookie.
    for (const session of [bob.token, null]) {
      const l = await link();
      const res = await callback(l.state, {
        keepbox_sso: l.cookie,
        ...(session && { cloud_session: session }),
      });
      expect(res.headers.location).toBe('http://cloud.test/sign-in?sso_error=expired');
    }
    // Alice's own browser gets through (to the provider's refusal).
    const l = await link();
    const res = await callback(l.state, { keepbox_sso: l.cookie, cloud_session: alice.token });
    expect(res.headers.location).toBe('http://cloud.test/sign-in?sso_error=denied');
  });
});

describe.skipIf(!keycloak)('single sign-on with Keycloak', () => {
  beforeAll(async () => {
    h = await createHarness();
    adminToken = (await createAdmin(h)).token;
    const res = await call(h, 'POST', '/admin/sso/providers', {
      token: adminToken,
      body: provider(),
    });
    expect(res.statusCode, res.body).toBe(201);
    const created = res.json<{ id: string; hasSecret: boolean; lastCheckError: string | null }>();
    providerId = created.id;
    expect(created).toMatchObject({ hasSecret: true, lastCheckError: null });
    expect(res.body).not.toContain('dev-only-cloud-client-secret');
  });
  afterAll(() => h?.close());

  it('lists the provider for the sign-in page', async () => {
    const res = await call(h, 'GET', '/auth/sso/providers');
    expect(res.json()).toEqual([{ slug: 'keycloak', name: 'Company SSO' }]);
  });

  it('creates an account at first sign-in, with groups, and signs in to the same one after', async () => {
    const first = await signIn('sam', '/photos');
    expect(first.status).toBe(302);
    expect(first.location).toBe('http://cloud.test/photos');
    expect(first.token).not.toBeNull();
    const sam = await me(first.token!);
    expect(sam).toMatchObject({ email: 'sam@sso.test', displayName: 'Sam Single', isAdmin: false });
    // A personal space, like any account.
    const spaces = (await call(h, 'GET', '/spaces', { cookie: first.token! })).json<
      { kind: string }[]
    >();
    expect(spaces.some((s) => s.kind === 'personal')).toBe(true);
    // The provider's groups came along.
    const groups = await withSystem(h.db.db, (tx) =>
      tx
        .select({ name: schema.groups.name })
        .from(schema.groupMembers)
        .innerJoin(schema.groups, eq(schema.groups.id, schema.groupMembers.groupId))
        .where(eq(schema.groupMembers.userId, sam.id)),
    );
    expect(groups.map((g) => g.name)).toEqual(['Design']);

    const again = await signIn('sam');
    expect((await me(again.token!)).id).toBe(sam.id);

    // Groups the provider stops listing are removed (only memberships it gave).
    expect((await update({ groupsClaim: 'no_such_claim' })).statusCode).toBe(200);
    await signIn('sam');
    const after = await withSystem(h.db.db, (tx) =>
      tx.select().from(schema.groupMembers).where(eq(schema.groupMembers.userId, sam.id)),
    );
    expect(after).toEqual([]);
    await update({});
  });

  it('makes members of the admin group administrators, and only removes rights it gave', async () => {
    const ada = await signIn('ada');
    expect((await me(ada.token!)).isAdmin).toBe(true);
    await update({ adminGroup: 'someone-else' });
    const later = await signIn('ada');
    expect((await me(later.token!)).isAdmin).toBe(false);
    await update({});
  });

  it('can ask the provider to show its account picker every time', async () => {
    const startUrl = async () =>
      new URL(
        (
          await h.app.inject({
            method: 'GET',
            url: '/api/v1/auth/sso/keycloak/start',
            headers: { 'x-forwarded-for': randomIp() },
          })
        ).headers.location as string,
      );
    expect((await startUrl()).searchParams.get('prompt')).toBeNull();
    await update({ selectAccount: true });
    expect((await startUrl()).searchParams.get('prompt')).toBe('select_account');
    // The provider still signs people in with it.
    expect((await signIn('ada')).token).toBeTruthy();
    await update({});
  });

  it('refuses unverified emails, other domains, and existing accounts unless linked', async () => {
    expect((await signIn('una')).location).toBe(
      'http://cloud.test/sign-in?sso_error=email_not_verified',
    );
    // Unless the administrator trusts this provider's addresses (Entra ID sends no email_verified).
    await update({ trustEmail: true });
    expect((await signIn('una')).token).toBeTruthy();
    await update({});
    expect((await signIn('lee')).location).toBe(
      'http://cloud.test/sign-in?sso_error=domain_not_allowed',
    );

    // Kim already has a local account with that email.
    const res = await call(h, 'POST', '/admin/users', {
      token: adminToken,
      body: { email: 'kim@sso.test', displayName: 'Kim Local', password: PASSWORD },
    });
    expect(res.statusCode).toBe(201);
    const kimId = res.json<{ id: string }>().id;
    expect((await signIn('kim')).location).toBe(
      'http://cloud.test/sign-in?sso_error=account_exists',
    );

    // Kim connects it herself: signed in locally, then at the provider.
    const local = await login(h, 'kim@sso.test');
    const link = await call(h, 'POST', '/auth/sso/keycloak/link', { token: local.token });
    expect(link.statusCode).toBe(200);
    const back = await idpLogin(link.json<{ url: string }>().url, 'kim');
    const done = await h.app.inject({ method: 'GET', url: `${back.pathname}${back.search}` });
    expect(done.headers.location).toBe('http://cloud.test/account/security?linked=keycloak');
    expect(cookieValue(done.headers['set-cookie'])).toBeNull(); // linking doesn't switch sessions

    const viaSso = await signIn('kim');
    expect((await me(viaSso.token!)).id).toBe(kimId);
    const mine = (await call(h, 'GET', '/auth/identities', { token: local.token })).json<{
      identities: { id: string; providerName: string }[];
      hasPassword: boolean;
    }>();
    expect(mine).toMatchObject({
      hasPassword: true,
      identities: [{ providerName: 'Company SSO' }],
    });
    // Administrators see and can remove the connection.
    const seen = (
      await call(h, 'GET', `/admin/users/${kimId}/identities`, { token: adminToken })
    ).json<{ id: string }[]>();
    expect(seen).toHaveLength(1);
    expect(
      (
        await call(h, 'DELETE', `/admin/users/${kimId}/identities/${seen[0]!.id}`, {
          token: adminToken,
        })
      ).statusCode,
    ).toBe(204);
    expect((await signIn('kim')).location).toBe(
      'http://cloud.test/sign-in?sso_error=account_exists',
    );
  });

  it('links by verified email only when the provider is trusted to', async () => {
    await call(h, 'POST', '/admin/users', {
      token: adminToken,
      body: { email: 'ada.local@example.test', displayName: 'Not Ada', password: PASSWORD },
    });
    // (Kim's identity was removed above; with link-by-email on she connects automatically.)
    await update({ linkByEmail: true });
    const res = await signIn('kim');
    expect(res.status).toBe(302);
    expect((await me(res.token!)).email).toBe('kim@sso.test');
    await update({});
  });

  it('keeps where a refused sign-in was going, so trying again still gets there', async () => {
    // An app's approval page (CLOUD-39): after a refusal, the retry must still lead back to it.
    const next = '/login/client?flow=01a20142-466d-7bf9-901b-b05e595bda6c';
    expect((await signIn('lee', next)).location).toBe(
      `http://cloud.test/sign-in?sso_error=domain_not_allowed&next=${encodeURIComponent(next)}`,
    );
    // The provider itself refusing (Entra's AADSTS errors come back as error=invalid_request).
    const start = await h.app.inject({
      method: 'GET',
      url: `/api/v1/auth/sso/keycloak/start?returnTo=${encodeURIComponent(next)}`,
    });
    const state = new URL(start.headers.location as string).searchParams.get('state');
    const refused = await h.app.inject({
      method: 'GET',
      url: `/api/v1/auth/sso/keycloak/callback?error=invalid_request&state=${state}`,
      cookies: { keepbox_sso: binding(start)! },
    });
    expect(refused.headers.location).toBe(
      `http://cloud.test/sign-in?sso_error=provider_error&next=${encodeURIComponent(next)}`,
    );
  });

  it('never reuses a sign-in, and never sends people off-site', async () => {
    const first = await signIn('sam', '//evil.example/steal');
    expect(first.location).toBe('http://cloud.test/files');
    const replay = await h.app.inject({ method: 'GET', url: first.callbackPath });
    expect(replay.headers.location).toBe('http://cloud.test/sign-in?sso_error=expired');
    expect(cookieValue(replay.headers['set-cookie'])).toBeNull();
    const forged = await h.app.inject({
      method: 'GET',
      url: '/api/v1/auth/sso/keycloak/callback?state=forged&code=whatever',
    });
    expect(forged.headers.location).toBe('http://cloud.test/sign-in?sso_error=expired');
  });

  it('signs out at the provider too', async () => {
    const s = await signIn('sam');
    const out = await call(h, 'POST', '/auth/logout', { cookie: s.token! });
    expect(out.statusCode).toBe(200);
    const redirect = new URL(out.json<{ redirect: string }>().redirect);
    expect(redirect.href.startsWith(`${ISSUER}/protocol/openid-connect/logout`)).toBe(true);
    expect(redirect.searchParams.get('post_logout_redirect_uri')).toBe(
      'http://cloud.test/sign-in?signed_out=1',
    );
    expect(redirect.searchParams.get('id_token_hint')).toBeTruthy();
    // The Keepbox session is gone either way.
    expect((await call(h, 'GET', '/auth/session', { cookie: s.token! })).statusCode).toBe(401);
  });

  it('turns away disabled accounts', async () => {
    const s = await signIn('sam');
    const sam = await me(s.token!);
    await withSystem(h.db.db, (tx) =>
      tx.update(schema.users).set({ status: 'disabled' }).where(eq(schema.users.id, sam.id)),
    );
    expect((await signIn('sam')).location).toBe('http://cloud.test/sign-in?sso_error=disabled');
  });

  it('checks provider settings', async () => {
    const bad = await call(h, 'POST', '/admin/sso/providers', {
      token: adminToken,
      body: provider({ slug: 'bad', issuer: 'ftp://example.test' }),
    });
    expect(bad.statusCode).toBe(400);
    const unreachable = await call(h, 'POST', '/admin/sso/providers', {
      token: adminToken,
      body: provider({ slug: 'gone', issuer: 'http://127.0.0.1:9/realms/none', enabled: false }),
    });
    expect(unreachable.statusCode).toBe(201);
    expect(unreachable.json<{ lastCheckError: string | null }>().lastCheckError).toBeTruthy();
    // Disabled providers aren't offered.
    expect((await call(h, 'GET', '/auth/sso/providers')).json()).toHaveLength(1);
  });
});

describe('verified email addresses', () => {
  it('takes email_verified, Entra’s xms_edov, or a trusted provider’s word', () => {
    expect(emailVerified({ email_verified: true }, false)).toBe(true);
    expect(emailVerified({ email_verified: 'true' }, false)).toBe(true);
    expect(emailVerified({ xms_edov: true }, false)).toBe(true);
    expect(emailVerified({ xms_edov: '1' }, false)).toBe(true);
    expect(emailVerified({ email_verified: false }, false)).toBe(false);
    expect(emailVerified({}, false)).toBe(false);
    expect(emailVerified({}, true)).toBe(true);
  });
});
