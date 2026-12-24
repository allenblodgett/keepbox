import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  type Harness,
} from '../../../test/harness.ts';

/** Extensions (CLOUD-55): installing, approving, tokens, lifecycle. */
let h: Harness;
let server: Server;
let origin: string;
let admin: { token: string };
let me: { token: string; space: string };
let manifest: Record<string, unknown>;

const baseManifest = () => ({
  manifestVersion: 1,
  id: 'com.example.wordcount',
  name: 'Word count',
  version: '1.0.0',
  description: 'Counts words in text files',
  publisher: { name: 'Example', url: 'https://example.com' },
  scopes: ['files:read'],
  contributes: {
    fileHandlers: [
      { id: 'view', title: 'Word count', extensions: ['txt', 'md'], url: 'view.html' },
    ],
    itemActions: [
      {
        id: 'count',
        title: 'Count words',
        appliesTo: 'files',
        multiple: true,
        url: '/action.html',
      },
    ],
    sidebarPanels: [{ id: 'stats', title: 'Stats', appliesTo: 'both', url: './panel.html' }],
  },
});

const install = (url = `${origin}/manifest.json`, allowPrivate = true) =>
  call(h, 'POST', '/admin/extensions', { token: admin.token, body: { url, allowPrivate } });

beforeAll(async () => {
  h = await createHarness();
  server = createServer((req, res) => {
    if (req.url === '/manifest.json')
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(manifest));
    else if (req.url === '/broken.json') res.writeHead(200).end('{nope');
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const a = await createAdmin(h);
  admin = { token: a.token };
  const { email } = await createUser(h, a.token, 'Ellie');
  const auth = await login(h, email);
  const spaces = (await call(h, 'GET', '/spaces', { token: auth.token })).json<
    { id: string; kind: string }[]
  >();
  me = { token: auth.token, space: spaces.find((s) => s.kind === 'personal')!.id };
});
afterAll(async () => {
  server.close();
  await h.close();
});

describe('installing', () => {
  it('checks manifests: valid, same origin, reachable only with permission', async () => {
    manifest = baseManifest();
    const preview = await call(h, 'POST', '/admin/extensions/preview', {
      token: admin.token,
      body: { url: `${origin}/manifest.json`, allowPrivate: true },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const p = preview.json<{ contributions: { kind: string; url: string }[] }>();
    expect(p.contributions.map((c) => c.url)).toEqual([
      `${origin}/view.html`,
      `${origin}/action.html`,
      `${origin}/panel.html`,
    ]);

    // Private addresses need the administrator's say-so.
    expect(
      (await install(`${origin}/manifest.json`, false)).json<{ title: string }>().title,
    ).toMatch(/https|private network/);
    expect((await install(`${origin}/broken.json`)).json<{ title: string }>().title).toMatch(
      /valid JSON/,
    );

    manifest = { ...baseManifest(), scopes: ['admin'] };
    expect((await install()).json<{ title: string }>().title).toMatch(/scopes/);
    manifest = baseManifest();
    (manifest.contributes as { sidebarPanels: { url: string }[] }).sidebarPanels[0]!.url =
      'https://elsewhere.example/p.html';
    expect((await install()).json<{ title: string }>().title).toMatch(/own origin/);

    manifest = baseManifest();
    const res = await install();
    expect(res.statusCode, res.body).toBe(201);
    expect((await install()).statusCode).toBe(409);
    expect(
      (
        await call(h, 'POST', '/admin/extensions', {
          token: me.token,
          body: { url: `${origin}/manifest.json` },
        })
      ).statusCode,
    ).toBe(403);
  });
});

describe('using an extension', () => {
  let extId: string;

  it('asks each person once, then hands out scoped tokens usable from the extension’s origin', async () => {
    const contributions = (await call(h, 'GET', '/auth/extensions', { token: me.token })).json<
      { extensionId: string; kind: string }[]
    >();
    expect(contributions.map((c) => c.kind)).toEqual(['fileHandler', 'itemAction', 'sidebarPanel']);
    extId = contributions[0]!.extensionId;

    const first = await call(h, 'POST', `/auth/extensions/${extId}/token`, { token: me.token });
    expect(first.json()).toMatchObject({
      consentRequired: true,
      scopes: ['files:read'],
      name: 'Word count',
    });
    const consent = await call(h, 'POST', `/auth/extensions/${extId}/consent`, { token: me.token });
    expect(consent.statusCode, consent.body).toBe(200);
    const again = (
      await call(h, 'POST', `/auth/extensions/${extId}/token`, { token: me.token })
    ).json<{ consentRequired: boolean; accessToken: string }>();
    expect(again.consentRequired).toBe(false);
    const token = again.accessToken;

    // From the extension's frame: another origin, Bearer token, CORS.
    const read = await h.app.inject({
      method: 'GET',
      url: `/api/v1/files?spaceId=${me.space}`,
      headers: { authorization: `Bearer ${token}`, origin },
    });
    expect(read.statusCode).toBe(200);
    expect(read.headers['access-control-allow-origin']).toBe('*');
    expect(read.headers['access-control-allow-credentials']).toBeUndefined();
    const preflight = await h.app.inject({
      method: 'OPTIONS',
      url: '/api/v1/files/folders',
      headers: { origin, 'access-control-request-method': 'POST' },
    });
    expect(preflight.statusCode).toBe(204);
    const write = await h.app.inject({
      method: 'POST',
      url: '/api/v1/files/folders',
      headers: { authorization: `Bearer ${token}`, origin },
      payload: { spaceId: me.space, name: 'nope' },
    });
    expect(write.statusCode).toBe(403); // scopes: files:read only
    // Extensions can't approve themselves or reach account settings.
    expect((await call(h, 'POST', `/auth/extensions/${extId}/consent`, { token })).statusCode).toBe(
      403,
    );
    // Cookies from another origin are still refused.
    const csrf = await h.app.inject({
      method: 'POST',
      url: '/api/v1/files/folders',
      headers: { origin },
      cookies: { cloud_session: me.token },
      payload: { spaceId: me.space, name: 'csrf' },
    });
    expect(csrf.statusCode).toBe(403);

    const apps = (await call(h, 'GET', '/auth/oauth/grants', { token: me.token })).json<
      { appName: string; registration: string }[]
    >();
    expect(apps.find((a) => a.appName === 'Word count')?.registration).toBe('extension');
    const oauthApps = (await call(h, 'GET', '/admin/oauth/clients', { token: admin.token })).json<
      { name: string }[]
    >();
    expect(oauthApps.map((c) => c.name)).not.toContain('Word count');
  });

  it('asks again when an update wants more, and stops when turned off or removed', async () => {
    const before = (
      await call(h, 'POST', `/auth/extensions/${extId}/token`, { token: me.token })
    ).json<{ accessToken: string }>().accessToken;
    manifest = { ...baseManifest(), version: '1.1.0', scopes: ['files:read', 'comments:write'] };
    const updated = await call(h, 'POST', `/admin/extensions/${extId}/update`, {
      token: admin.token,
    });
    expect(updated.json()).toEqual({ version: '1.1.0', addedScopes: ['comments:write'] });
    expect((await call(h, 'GET', '/auth/session', { token: before })).statusCode).toBe(401);
    expect(
      (await call(h, 'POST', `/auth/extensions/${extId}/token`, { token: me.token })).json(),
    ).toMatchObject({
      consentRequired: true,
      scopes: ['files:read', 'comments:write'],
    });
    const t = (
      await call(h, 'POST', `/auth/extensions/${extId}/consent`, { token: me.token })
    ).json<{ accessToken: string }>();

    await call(h, 'PATCH', `/admin/extensions/${extId}`, {
      token: admin.token,
      body: { enabled: false },
    });
    expect((await call(h, 'GET', '/auth/session', { token: t.accessToken })).statusCode).toBe(401);
    expect((await call(h, 'GET', '/auth/extensions', { token: me.token })).json()).toEqual([]);
    expect(
      (await call(h, 'POST', `/auth/extensions/${extId}/token`, { token: me.token })).statusCode,
    ).toBe(404);

    await call(h, 'PATCH', `/admin/extensions/${extId}`, {
      token: admin.token,
      body: { enabled: true },
    });
    expect(
      (await call(h, 'DELETE', `/admin/extensions/${extId}`, { token: admin.token })).statusCode,
    ).toBe(204);
    expect((await call(h, 'GET', '/admin/extensions', { token: admin.token })).json()).toEqual([]);
    const apps = (await call(h, 'GET', '/auth/oauth/grants', { token: me.token })).json<
      { appName: string }[]
    >();
    expect(apps.map((a) => a.appName)).not.toContain('Word count');
  });
});
