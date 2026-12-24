import { generateKeyPairSync, sign } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  PUBLIC_URL,
  randomIp,
  type Harness,
} from '../../../test/harness.ts';
import { OfficeService, parseDiscovery, decodeUtf7, actionUrl } from './service.ts';

const OFFICE = 'http://office.test:9980';
let proofKey: { modulus: string; exponent: string } | null = null;
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });

/** A stand-in office server: just its WOPI discovery document. */
const discoveryXml = () => `<?xml version="1.0" encoding="utf-8"?>
<wopi-discovery><net-zone name="external-http">
 <app name="writer"><action default="true" ext="docx" name="edit" urlsrc="${OFFICE}/browser/abc/cool.html?"/>
  <action ext="docx" name="view" urlsrc="${OFFICE}/browser/abc/cool.html?&lt;ui=UI_LLCC&amp;&gt;"/>
  <action ext="odt" name="edit" urlsrc="${OFFICE}/browser/abc/cool.html?"/></app>
 <app name="calc"><action ext="xlsx" name="view" urlsrc="${OFFICE}/browser/abc/cool.html?"/></app>
</net-zone>${proofKey ? `<proof-key value="x" modulus="${proofKey.modulus}" exponent="${proofKey.exponent}" oldvalue="x" oldmodulus="${proofKey.modulus}" oldexponent="${proofKey.exponent}"/>` : ''}
</wopi-discovery>`;
const fakeFetch: typeof fetch = (input) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url === `${OFFICE}/hosting/discovery`) return Promise.resolve(new Response(discoveryXml()));
  return Promise.reject(new Error('connection refused'));
};

let h: Harness;
let adminToken: string;
let alice: { token: string; space: string; id: string };
let bob: { token: string; space: string; id: string };
const SECRET = 'test-secret-'.padEnd(40, 'x');

async function person(name: string) {
  const { email } = await createUser(h, adminToken, name);
  const token = (await login(h, email)).token;
  const spaces = (await call(h, 'GET', '/spaces', { token })).json<
    { id: string; kind: string }[]
  >();
  const id = (await call(h, 'GET', '/auth/session', { token })).json<{ user: { id: string } }>()
    .user.id;
  return { token, space: spaces.find((s) => s.kind === 'personal')!.id, id };
}

const upload = async (who: typeof alice, name: string, content: string) =>
  (
    await h.app.inject({
      method: 'PUT',
      url: `/api/v1/files/content?spaceId=${who.space}&name=${encodeURIComponent(name)}`,
      headers: { authorization: `Bearer ${who.token}`, 'content-type': 'application/octet-stream' },
      payload: content,
    })
  ).json<{ node: { id: string } }>().node.id;

/** The office server calling Keepbox's WOPI endpoints (no cookies, no bearer: only the token). */
const wopi = (
  method: 'GET' | 'POST',
  path: string,
  token: string,
  headers: Record<string, string> = {},
  payload?: string,
) =>
  h.app.inject({
    method,
    url: `/api/v1/wopi/files/${path}${path.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`,
    headers: { 'x-forwarded-for': randomIp(), ...headers },
    ...(payload !== undefined && { payload }),
  });

const session = async (who: typeof alice, nodeId: string) => {
  const res = await call(h, 'POST', '/office/sessions', { token: who.token, body: { nodeId } });
  expect(res.statusCode).toBe(200);
  return res.json<{ url: string; accessToken: string; mode: 'edit' | 'view' }>();
};

beforeAll(async () => {
  h = await createHarness({ officeFetch: fakeFetch });
  adminToken = (await createAdmin(h)).token;
  alice = await person('alice');
  bob = await person('bob');
});
afterAll(async () => {
  await call(h, 'DELETE', '/admin/office', { token: adminToken });
  await h.close();
});

describe('discovery and helpers', () => {
  it('parses actions and builds editor URLs; decodes UTF-7 names', () => {
    const d = parseDiscovery(discoveryXml());
    expect(Object.keys(d.actions).sort()).toEqual(['docx', 'odt', 'xlsx']);
    expect(actionUrl(d.actions.docx!.view!, 'http://c/api/v1/wopi/files/1', 'de')).toBe(
      `${OFFICE}/browser/abc/cool.html?WOPISrc=${encodeURIComponent('http://c/api/v1/wopi/files/1')}&lang=de`,
    );
    expect(decodeUtf7('R+AOk-sum+AOk-')).toBe('R\u00e9sum\u00e9');
    expect(decodeUtf7('A+-B')).toBe('A+B');
  });
});

describe('Admin → Office', () => {
  it('only admins connect a server, and it must answer with a WOPI discovery', async () => {
    expect(
      (await call(h, 'PUT', '/admin/office', { token: alice.token, body: { serverUrl: OFFICE } }))
        .statusCode,
    ).toBe(403);
    const bad = await call(h, 'PUT', '/admin/office', {
      token: adminToken,
      body: { serverUrl: 'http://nowhere.test' },
    });
    expect(bad.statusCode).toBe(422);
    const ok = await call(h, 'PUT', '/admin/office', {
      token: adminToken,
      body: { serverUrl: `${OFFICE}/` },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      configured: true,
      serverUrl: OFFICE,
      formats: 3,
      proofKeys: false,
    });
    const caps = (await call(h, 'GET', '/office/capabilities', { token: bob.token })).json<{
      edit: string[];
      view: string[];
    }>();
    expect(caps.edit.sort()).toEqual(['docx', 'odt']);
    expect(caps.view.sort()).toEqual(['docx', 'odt', 'xlsx']);
  });
});

describe('editing over WOPI', () => {
  it('opens, reads and saves a document as a new version; viewers can only read', async () => {
    const doc = await upload(alice, `report-${Date.now()}.docx`, 'version one');
    const s = await session(alice, doc);
    expect(s.mode).toBe('edit');
    expect(s.url).toContain(
      `WOPISrc=${encodeURIComponent(`${PUBLIC_URL}/api/v1/wopi/files/${doc}`)}`,
    );

    const info = (await wopi('GET', doc, s.accessToken)).json<Record<string, unknown>>();
    expect(info).toMatchObject({
      UserCanWrite: true,
      Size: 11,
      SupportsLocks: true,
      IsAnonymousUser: false,
    });
    expect(info.PostMessageOrigin).toBe(PUBLIC_URL);
    expect((await wopi('GET', `${doc}/contents`, s.accessToken)).body).toBe('version one');

    const put = await wopi(
      'POST',
      `${doc}/contents`,
      s.accessToken,
      { 'x-wopi-override': 'PUT' },
      'version two',
    );
    expect(put.statusCode).toBe(200);
    expect((await wopi('GET', `${doc}/contents`, s.accessToken)).body).toBe('version two');
    const versions = (await call(h, 'GET', `/files/${doc}/versions`, { token: alice.token })).json<
      unknown[]
    >();
    expect(versions).toHaveLength(2);

    // Bob can view (shared with him), not edit.
    await call(h, 'POST', `/access/files.node/${doc}`, {
      token: alice.token,
      body: { principalType: 'user', principalId: bob.id, role: 'viewer' },
    });
    const v = await session(bob, doc);
    expect(v.mode).toBe('view');
    expect((await wopi('GET', doc, v.accessToken)).json()).toMatchObject({
      UserCanWrite: false,
      ReadOnly: true,
    });
    expect((await wopi('POST', `${doc}/contents`, v.accessToken, {}, 'nope')).statusCode).toBe(401);

    // Taking access away works at once, even with a token still in hand.
    const access = (await call(h, 'GET', `/access/files.node/${doc}`, { token: alice.token })).json<
      { grantId: string | null; principalId: string }[]
    >();
    const grant = access.find((a) => a.principalId === bob.id)!.grantId!;
    await call(h, 'DELETE', `/access/grants/${grant}`, { token: alice.token });
    expect((await wopi('GET', doc, v.accessToken)).statusCode).toBe(404);
  });

  it('refuses forged, swapped and expired tokens', async () => {
    const doc = await upload(alice, `t-${Date.now()}.docx`, 'x');
    const other = await upload(alice, `u-${Date.now()}.docx`, 'y');
    const { accessToken } = await session(alice, doc);
    const [body, sig] = accessToken.split('.');
    expect((await wopi('GET', doc, `${body}.${sig!.slice(0, -2)}AA`)).statusCode).toBe(401);
    expect((await wopi('GET', other, accessToken)).statusCode).toBe(401);
    const svc = new OfficeService(h.db.db, h.files, { appSecret: SECRET, publicUrl: PUBLIC_URL });
    const old = svc.issueToken({ userId: alice.id }, doc, Date.now() - 11 * 3600_000);
    expect((await wopi('GET', doc, old.token)).statusCode).toBe(401);
    expect((await wopi('GET', doc, '')).statusCode).toBe(401);
  });

  it('honours WOPI locks, and refuses a save over someone else’s newer save', async () => {
    const doc = await upload(alice, `l-${Date.now()}.docx`, 'base');
    const { accessToken: t } = await session(alice, doc);
    const op = (o: string, h2: Record<string, string> = {}) =>
      wopi('POST', doc, t, { 'x-wopi-override': o, ...h2 });

    expect((await op('LOCK', { 'x-wopi-lock': 'A' })).statusCode).toBe(200);
    const blocked = await wopi('POST', `${doc}/contents`, t, {}, 'no lock');
    expect(blocked.statusCode).toBe(409);
    expect(blocked.headers['x-wopi-lock']).toBe('A');
    expect(
      (await wopi('POST', `${doc}/contents`, t, { 'x-wopi-lock': 'A' }, 'locked save')).statusCode,
    ).toBe(200);
    const clash = await op('LOCK', { 'x-wopi-lock': 'B' });
    expect(clash.statusCode).toBe(409);
    expect(clash.headers['x-wopi-lock']).toBe('A');
    expect((await op('REFRESH_LOCK', { 'x-wopi-lock': 'A' })).statusCode).toBe(200);
    expect((await op('GET_LOCK')).headers['x-wopi-lock']).toBe('A');
    expect((await op('LOCK', { 'x-wopi-lock': 'C', 'x-wopi-oldlock': 'A' })).statusCode).toBe(200);
    expect((await op('UNLOCK', { 'x-wopi-lock': 'C' })).statusCode).toBe(200);
    expect((await op('GET_LOCK')).headers['x-wopi-lock']).toBe('');

    // Collabora sends the time it loaded; a newer save in between is a conflict.
    const stale = await wopi(
      'POST',
      `${doc}/contents`,
      t,
      { 'x-cool-wopi-timestamp': '2001-01-01T00:00:00.000Z' },
      'old',
    );
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ COOLStatusCode: 1010 });
    const info = (await wopi('GET', doc, t)).json<{ LastModifiedTime: string }>();
    expect(
      (
        await wopi(
          'POST',
          `${doc}/contents`,
          t,
          { 'x-cool-wopi-timestamp': info.LastModifiedTime },
          'fresh',
        )
      ).statusCode,
    ).toBe(200);
  });

  it('renames (UTF-7, extension kept) and saves as a new file next to it', async () => {
    const doc = await upload(alice, `n-${Date.now()}.docx`, 'n');
    const { accessToken: t } = await session(alice, doc);
    const renamed = await wopi('POST', doc, t, {
      'x-wopi-override': 'RENAME_FILE',
      'x-wopi-requestedname': `R+AOk-sum+AOk- ${Date.now()}`,
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json<{ Name: string }>().Name).toMatch(/^Résumé \d+$/);
    expect((await wopi('GET', doc, t)).json<{ BaseFileName: string }>().BaseFileName).toMatch(
      /^Résumé \d+\.docx$/,
    );

    const pdf = await wopi(
      'POST',
      doc,
      t,
      { 'x-wopi-override': 'PUT_RELATIVE', 'x-wopi-suggestedtarget': '.pdf' },
      '%PDF-1.7',
    );
    expect(pdf.statusCode).toBe(200);
    expect(pdf.json<{ Name: string; Url: string }>().Name).toMatch(/^Résumé \d+\.pdf$/);
    expect(pdf.json<{ Url: string }>().Url).toContain('/api/v1/wopi/files/');
  });

  it('opens shared files through links: edit links edit, view links view', async () => {
    const folder = (
      await call(h, 'POST', '/files/folders', {
        token: alice.token,
        body: { spaceId: alice.space, name: `Team ${Date.now()}` },
      })
    ).json<{ id: string }>().id;
    const doc = (
      await h.app.inject({
        method: 'PUT',
        url: `/api/v1/files/content?spaceId=${alice.space}&parentId=${folder}&name=plan.docx`,
        headers: {
          authorization: `Bearer ${alice.token}`,
          'content-type': 'application/octet-stream',
        },
        payload: 'plan',
      })
    ).json<{ node: { id: string } }>().node.id;
    for (const [scope, mode] of [
      ['edit', 'edit'],
      ['view', 'view'],
    ] as const) {
      const { url } = (
        await call(h, 'POST', '/sharing/links', {
          token: alice.token,
          body: { nodeId: folder, scope },
        })
      ).json<{ url: string }>();
      const token = url.split('/s/')[1]!;
      const jar: Record<string, string> = {};
      const ip = randomIp();
      const open = await h.app.inject({
        method: 'POST',
        url: `/api/v1/public/links/${token}/open`,
        headers: { 'x-forwarded-for': ip, origin: PUBLIC_URL },
        payload: {},
      });
      for (const c of open.cookies) jar[c.name] = c.value;
      const s = await h.app.inject({
        method: 'POST',
        url: `/api/v1/public/links/${token}/office`,
        headers: { 'x-forwarded-for': ip, origin: PUBLIC_URL },
        cookies: jar,
        payload: { nodeId: doc },
      });
      expect(s.statusCode).toBe(200);
      const body = s.json<{ mode: string; accessToken: string }>();
      expect(body.mode).toBe(mode);
      expect((await wopi('GET', doc, body.accessToken)).json()).toMatchObject({
        IsAnonymousUser: true,
        UserFriendlyName: 'Guest',
        UserCanWrite: mode === 'edit',
      });
    }
  });
});

describe('new documents, templates and recent documents (CLOUD-29)', () => {
  it('creates blank documents in the chosen format, with unique names', async () => {
    const folder = (
      await call(h, 'POST', '/files/folders', {
        token: alice.token,
        body: { spaceId: alice.space, name: `New ${Date.now()}` },
      })
    ).json<{ id: string }>().id;
    const make = (kind: string) =>
      call(h, 'POST', '/office/documents', {
        token: alice.token,
        body: { spaceId: alice.space, parentId: folder, kind },
      });
    const first = await make('document');
    expect(first.statusCode).toBe(201);
    expect(first.json<{ name: string }>().name).toBe('New document.docx');
    expect((await make('document')).json<{ name: string }>().name).toBe('New document (1).docx');
    const content = await h.app.inject({
      method: 'GET',
      url: `/api/v1/files/${first.json<{ id: string }>().id}/content`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(content.rawPayload.subarray(0, 2).toString()).toBe('PK'); // a real Office file

    expect(
      (
        await call(h, 'PUT', '/admin/office/format', {
          token: alice.token,
          body: { format: 'odf' },
        })
      ).statusCode,
    ).toBe(403);
    await call(h, 'PUT', '/admin/office/format', { token: adminToken, body: { format: 'odf' } });
    expect((await make('spreadsheet')).json<{ name: string }>().name).toBe('New spreadsheet.ods');
    expect((await make('presentation')).json<{ name: string }>().name).toBe('New presentation.odp');
    await call(h, 'PUT', '/admin/office/format', { token: adminToken, body: { format: 'ooxml' } });
    expect((await make('presentation')).json<{ name: string }>().name).toBe(
      'New presentation.pptx',
    );

    // Not into someone else's library.
    expect(
      (
        await call(h, 'POST', '/office/documents', {
          token: bob.token,
          body: { spaceId: alice.space, kind: 'document' },
        })
      ).statusCode,
    ).toBe(404);
  });

  it('lists templates from the Templates folder and copies one into a new document', async () => {
    let templates = (await call(h, 'GET', '/files?spaceId=' + alice.space, { token: alice.token }))
      .json<{ id: string; name: string; kind: string }[]>()
      .find((n) => n.name === 'Templates' && n.kind === 'folder')?.id;
    templates ??= (
      await call(h, 'POST', '/files/folders', {
        token: alice.token,
        body: { spaceId: alice.space, name: 'Templates' },
      })
    ).json<{ id: string }>().id;
    const letterhead = (
      await h.app.inject({
        method: 'PUT',
        url: `/api/v1/files/content?spaceId=${alice.space}&parentId=${templates}&name=Letterhead.docx`,
        headers: {
          authorization: `Bearer ${alice.token}`,
          'content-type': 'application/octet-stream',
        },
        payload: 'letterhead-bytes',
      })
    ).json<{ node: { id: string } }>().node.id;
    await h.app.inject({
      method: 'PUT',
      url: `/api/v1/files/content?spaceId=${alice.space}&parentId=${templates}&name=logo.png`,
      headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'image/png' },
      payload: 'png',
    });
    const list = (
      await call(h, 'GET', `/office/templates?spaceId=${alice.space}`, { token: alice.token })
    ).json<{ id: string; name: string }[]>();
    expect(list.map((t) => t.name)).toContain('Letterhead.docx');
    expect(list.map((t) => t.name)).not.toContain('logo.png');
    expect((await call(h, 'GET', `/office/templates`, { token: bob.token })).json()).toEqual([]);

    const made = await call(h, 'POST', '/office/documents', {
      token: alice.token,
      body: { spaceId: alice.space, templateId: letterhead, name: `Letter to Bob ${Date.now()}` },
    });
    expect(made.json<{ name: string }>().name).toMatch(/^Letter to Bob \d+\.docx$/);
    const copy = await h.app.inject({
      method: 'GET',
      url: `/api/v1/files/${made.json<{ id: string }>().id}/content`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(copy.body).toBe('letterhead-bytes');
  });

  it('lists recent documents, newest first, and only your own', async () => {
    const name = `Recent ${Date.now()}`;
    await call(h, 'POST', '/office/documents', {
      token: alice.token,
      body: { spaceId: alice.space, kind: 'spreadsheet', name },
    });
    const recent = (await call(h, 'GET', '/office/recent', { token: alice.token })).json<
      { name: string }[]
    >();
    expect(recent[0]!.name).toBe(`${name}.xlsx`);
    expect(recent.every((n) => /\.(docx|xlsx|pptx|odt|ods|odp)$/.test(n.name))).toBe(true);
    const bobs = (await call(h, 'GET', '/office/recent', { token: bob.token })).json<
      { name: string }[]
    >();
    expect(bobs.some((n) => n.name === `${name}.xlsx`)).toBe(false);
  });
});

describe('the bundled office server (OFFICE_URL)', () => {
  it('is connected at start-up unless an administrator set one up, and survives being down', async () => {
    const svc = new OfficeService(h.db.db, h.files, {
      appSecret: SECRET,
      publicUrl: PUBLIC_URL,
      fetch: fakeFetch,
    });
    const log = { info: () => {}, warn: () => {} };
    await call(h, 'DELETE', '/admin/office', { token: adminToken });

    expect(
      await svc.connectInstallationServer(
        { serverUrl: 'http://cloud.test', discoveryUrl: OFFICE, wopiUrl: 'http://api:4000' },
        log,
        { attempts: 1 },
      ),
    ).toBe('connected');
    const bundled = (await call(h, 'GET', '/admin/office', { token: adminToken })).json<
      Record<string, unknown>
    >();
    expect(bundled).toMatchObject({
      source: 'installation',
      serverUrl: 'http://cloud.test',
      discoveryUrl: OFFICE,
      wopiUrl: 'http://api:4000',
      formats: 3,
    });

    // An administrator's own choice is never replaced at start-up.
    await call(h, 'PUT', '/admin/office', { token: adminToken, body: { serverUrl: OFFICE } });
    expect(
      await svc.connectInstallationServer(
        { serverUrl: 'http://cloud.test', discoveryUrl: OFFICE },
        log,
        { attempts: 1 },
      ),
    ).toBe('admin');
    expect((await call(h, 'GET', '/admin/office', { token: adminToken })).json()).toMatchObject({
      source: 'admin',
      serverUrl: OFFICE,
    });

    // Not reachable: Keepbox starts anyway; documents open as previews.
    await call(h, 'DELETE', '/admin/office', { token: adminToken });
    expect(
      await svc.connectInstallationServer({ serverUrl: 'http://down.test' }, log, {
        attempts: 2,
        delayMs: 10,
      }),
    ).toBe('unreachable');
    await call(h, 'PUT', '/admin/office', { token: adminToken, body: { serverUrl: OFFICE } });
  });
});

describe('proof keys', () => {
  it('when the office server publishes proof keys, unsigned or forged calls are refused', async () => {
    const jwk = keys.publicKey.export({ format: 'jwk' });
    proofKey = {
      modulus: Buffer.from(jwk.n!, 'base64url').toString('base64'),
      exponent: Buffer.from(jwk.e!, 'base64url').toString('base64'),
    };
    await call(h, 'PUT', '/admin/office', { token: adminToken, body: { serverUrl: OFFICE } });
    const doc = await upload(alice, `p-${Date.now()}.docx`, 'p');
    const { accessToken } = await session(alice, doc);
    expect((await wopi('GET', doc, accessToken)).statusCode).toBe(401);

    const path = `/api/v1/wopi/files/${doc}?access_token=${encodeURIComponent(accessToken)}`;
    const ticks = BigInt(Date.now()) * 10000n + 621355968000000000n;
    const tokenBytes = Buffer.from(accessToken);
    const urlBytes = Buffer.from(`${PUBLIC_URL}${path}`.toUpperCase());
    const int = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeInt32BE(n);
      return b;
    };
    const t = Buffer.alloc(8);
    t.writeBigInt64BE(ticks);
    const data = Buffer.concat([
      int(tokenBytes.length),
      tokenBytes,
      int(urlBytes.length),
      urlBytes,
      int(8),
      t,
    ]);
    const proof = sign('RSA-SHA256', data, keys.privateKey).toString('base64');
    const signed = await h.app.inject({
      method: 'GET',
      url: path,
      headers: {
        'x-wopi-proof': proof,
        'x-wopi-proofold': proof,
        'x-wopi-timestamp': ticks.toString(),
        'x-forwarded-for': randomIp(),
      },
    });
    expect(signed.statusCode).toBe(200);
    const forged = await h.app.inject({
      method: 'GET',
      url: path,
      headers: {
        'x-wopi-proof': proof.replace(/^./, 'A'),
        'x-wopi-timestamp': ticks.toString(),
        'x-forwarded-for': randomIp(),
      },
    });
    expect(forged.statusCode).toBe(401);
    // A timestamp that isn't a number: refused, not a server error.
    for (const stamp of ['soon', '1e30', '-5', '99999999999999999999999'])
      expect(
        (
          await h.app.inject({
            method: 'GET',
            url: path,
            headers: {
              'x-wopi-proof': proof,
              'x-wopi-timestamp': stamp,
              'x-forwarded-for': randomIp(),
            },
          })
        ).statusCode,
        stamp,
      ).toBe(401);
    proofKey = null;
    await call(h, 'PUT', '/admin/office', { token: adminToken, body: { serverUrl: OFFICE } });
  });
});
