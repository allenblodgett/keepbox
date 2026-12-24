import { Readable } from 'node:stream';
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

let h: Harness;
let admin: string;
let alice: { token: string; space: string };

const upload = (space: string, token: string, name: string, content: string, parentId?: string) =>
  h.app.inject({
    method: 'PUT',
    url: `/api/v1/files/content?spaceId=${space}&name=${encodeURIComponent(name)}${parentId ? `&parentId=${parentId}` : ''}`,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
    payload: content,
  });

/** An anonymous visitor: no account, just the link (and its cookie jar). */
function visitor() {
  const jar: Record<string, string> = {};
  const ip = randomIp();
  return async (
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    payload?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const res = await h.app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { 'x-forwarded-for': ip, origin: 'http://cloud.test', ...headers },
      cookies: jar,
      ...(payload !== undefined && { payload: payload as string }),
    });
    for (const c of res.cookies) jar[c.name] = c.value;
    return res;
  };
}

beforeAll(async () => {
  h = await createHarness();
  admin = (await createAdmin(h)).token;
  const { email } = await createUser(h, admin, 'alice');
  const token = (await login(h, email)).token;
  const spaces = (await call(h, 'GET', '/spaces', { token })).json<
    { id: string; kind: string }[]
  >();
  alice = { token, space: spaces.find((s) => s.kind === 'personal')!.id };
});
afterAll(() => h.close());

async function sharedFolder() {
  const folder = (
    await call(h, 'POST', '/files/folders', {
      token: alice.token,
      body: { spaceId: alice.space, name: `Shared ${Date.now()}` },
    })
  ).json<{ id: string; name: string }>();
  const file = (
    await upload(alice.space, alice.token, 'hello.txt', 'hello world', folder.id)
  ).json<{ node: { id: string } }>();
  return { folder, fileId: file.node.id };
}

describe('public links over HTTP', () => {
  it('runs the whole visitor journey: info, password, browse, download, zip', async () => {
    const { folder, fileId } = await sharedFolder();
    const created = await call(h, 'POST', '/sharing/links', {
      token: alice.token,
      body: { nodeId: folder.id, scope: 'view', password: 'open-sesame' },
    });
    expect(created.statusCode).toBe(201);
    const { url } = created.json<{ url: string }>();
    expect(url).toMatch(/^http:\/\/cloud\.test\/s\/[A-Za-z0-9_-]{43}$/);
    const token = url.split('/s/')[1]!;

    const v = visitor();
    const info = (await v('GET', `/public/links/${token}`)).json<Record<string, unknown>>();
    expect(info).toMatchObject({ name: folder.name, kind: 'folder', requiresPassword: true });
    expect((await v('GET', `/public/links/${token}/items`)).statusCode).toBe(401);
    expect((await v('POST', `/public/links/${token}/open`, { password: 'nope' })).statusCode).toBe(
      401,
    );

    const opened = await v('POST', `/public/links/${token}/open`, { password: 'open-sesame' });
    expect(opened.statusCode).toBe(200);
    const cookie = opened.cookies.find((c) => c.name === 'cloud_link_session')!;
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.path).toBe(`/api/v1/public/links/${token}`);

    const items = (await v('GET', `/public/links/${token}/items`)).json<{ name: string }[]>();
    expect(items.map((i) => i.name)).toEqual(['hello.txt']);
    const dl = await v('GET', `/public/links/${token}/content/${fileId}`);
    expect(dl.body).toBe('hello world');
    expect(dl.headers['content-security-policy']).toMatch(/^sandbox/);

    const zip = await v('GET', `/public/links/${token}/archive`);
    expect(zip.statusCode).toBe(200);
    expect(zip.headers['content-type']).toBe('application/zip');
    expect(Number(zip.headers['content-length'])).toBe(zip.rawPayload.length);
    expect(zip.rawPayload.includes(Buffer.from('hello world'))).toBe(true);
  });

  it('lets a file drop add files without seeing anything', async () => {
    const { folder } = await sharedFolder();
    const { url } = (
      await call(h, 'POST', '/sharing/links', {
        token: alice.token,
        body: { nodeId: folder.id, scope: 'upload' },
      })
    ).json<{ url: string }>();
    const token = url.split('/s/')[1]!;
    const v = visitor();
    await v('POST', `/public/links/${token}/open`, {});
    expect((await v('GET', `/public/links/${token}/items`)).json()).toEqual([]);
    const up = await v('PUT', `/public/links/${token}/upload?name=report.txt`, 'from a guest', {
      'content-type': 'text/plain',
    });
    expect(up.statusCode).toBe(201);
    const inFolder = (
      await call(h, 'GET', `/files?spaceId=${alice.space}&parentId=${folder.id}`, {
        token: alice.token,
      })
    ).json<{ name: string }[]>();
    expect(inFolder.map((n) => n.name)).toContain('report.txt');

    // A name already taken: stored as “report (1).txt”, but the visitor only
    // hears back the name they sent (security review L1).
    const again = await v('PUT', `/public/links/${token}/upload?name=report.txt`, 'again', {
      'content-type': 'text/plain',
    });
    expect(again.json()).toEqual({ name: 'report.txt', size: 5 });
    // Without a length, nothing is accepted (security review M3).
    const chunked = await v(
      'PUT',
      `/public/links/${token}/upload?name=endless.txt`,
      Readable.from([Buffer.from('a'), Buffer.from('b')]),
      { 'content-type': 'text/plain' },
    );
    expect(chunked.statusCode).toBe(411);
  });

  it('stops working the moment it is turned off', async () => {
    const { folder } = await sharedFolder();
    const created = (
      await call(h, 'POST', '/sharing/links', {
        token: alice.token,
        body: { nodeId: folder.id, scope: 'view' },
      })
    ).json<{ url: string; link: { id: string } }>();
    const token = created.url.split('/s/')[1]!;
    const v = visitor();
    await v('POST', `/public/links/${token}/open`, {});
    expect((await v('GET', `/public/links/${token}/items`)).statusCode).toBe(200);

    const listed = (
      await call(h, 'GET', `/sharing/links?nodeId=${folder.id}`, { token: alice.token })
    ).json<{ id: string }[]>();
    expect(listed.map((l) => l.id)).toContain(created.link.id);
    expect(
      (await call(h, 'DELETE', `/sharing/links/${created.link.id}`, { token: alice.token }))
        .statusCode,
    ).toBe(204);
    expect((await v('GET', `/public/links/${token}`)).statusCode).toBe(404);
    expect((await v('GET', `/public/links/${token}/items`)).statusCode).toBe(404);
  });

  it('limits password guesses per link, without blocking other links from the same address', async () => {
    const { folder } = await sharedFolder();
    const mk = async () =>
      (
        await call(h, 'POST', '/sharing/links', {
          token: alice.token,
          body: { nodeId: folder.id, scope: 'view', password: 'right-one' },
        })
      )
        .json<{ url: string }>()
        .url.split('/s/')[1]!;
    const [a, b] = [await mk(), await mk()];
    // Guesses from many addresses add up per link (security review L6).
    for (let i = 0; i < 11; i++) {
      const guess = await visitor()('POST', `/public/links/${a}/open`, { password: 'guess' });
      expect(guess.statusCode).toBe(401);
    }
    const v = visitor();
    expect((await v('POST', `/public/links/${a}/open`, { password: 'right-one' })).statusCode).toBe(
      429,
    );
    expect((await v('POST', `/public/links/${b}/open`, { password: 'right-one' })).statusCode).toBe(
      200,
    );
  });

  it('needs link passwords of at least 8 characters', async () => {
    const { folder } = await sharedFolder();
    const res = await call(h, 'POST', '/sharing/links', {
      token: alice.token,
      body: { nodeId: folder.id, scope: 'view', password: 'short' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('answers 404 for made-up tokens, with no hint whether anything exists', async () => {
    const v = visitor();
    const res = await v('GET', `/public/links/${'x'.repeat(43)}`);
    expect(res.statusCode).toBe(404);
  });
});

describe('zip downloads and the audit log', () => {
  it('zips a signed-in user’s folder', async () => {
    const { folder } = await sharedFolder();
    const res = await h.app.inject({
      method: 'GET',
      url: `/api/v1/files/archive?ids=${folder.id}`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toContain(`${folder.name}.zip`);
  });

  it('shows administrators who shared what', async () => {
    const { folder } = await sharedFolder();
    await call(h, 'POST', '/sharing/links', {
      token: alice.token,
      body: { nodeId: folder.id, scope: 'view' },
    });
    const events = (
      await call(h, 'GET', `/admin/audit?resourceId=${folder.id}`, { token: admin })
    ).json<{ action: string }[]>();
    expect(events.map((e) => e.action)).toContain('link.created');
    expect((await call(h, 'GET', '/admin/audit', { token: alice.token })).statusCode).toBe(403);
  });
});
