import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { schema, withSystem } from '@keepbox/db';
import { eq } from 'drizzle-orm';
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
let adminToken: string;

interface Person {
  id: string;
  token: string;
  space: string;
}
async function person(name: string): Promise<Person> {
  const { email, id } = await createUser(h, adminToken, name);
  const token = (await login(h, email)).token;
  const spaces = (await call(h, 'GET', '/spaces', { token })).json<
    { id: string; kind: string }[]
  >();
  return { id, token, space: spaces.find((s) => s.kind === 'personal')!.id };
}

/** Raw-body upload, as the browser's file picker or a sync client sends it. */
function upload(
  p: Person,
  name: string,
  content: string | Buffer,
  opts: { type?: string; sha?: string; parent?: string } = {},
) {
  const qs = new URLSearchParams({
    spaceId: p.space,
    name,
    ...(opts.parent && { parentId: opts.parent }),
  });
  return h.app.inject({
    method: 'PUT',
    url: `/api/v1/files/content?${qs.toString()}`,
    headers: {
      authorization: `Bearer ${p.token}`,
      'content-type': opts.type ?? 'application/octet-stream',
      'x-forwarded-for': randomIp(),
      ...(opts.sha && { 'x-content-sha256': opts.sha }),
    },
    payload: content,
  });
}

const get = (p: Person, url: string, headers: Record<string, string> = {}) =>
  h.app.inject({
    method: 'GET',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${p.token}`, ...headers },
  });

let alice: Person;
let bob: Person;

beforeAll(async () => {
  h = await createHarness();
  adminToken = (await createAdmin(h)).token;
  alice = await person('alice');
  bob = await person('bob');
});
afterAll(() => h.close());

describe('files over HTTP', () => {
  it('cuts off an upload of unknown length once it outgrows the quota', async () => {
    const carol = await person('carol');
    await withSystem(h.db.db, (tx) =>
      tx.update(schema.spaces).set({ quotaBytes: 1_000 }).where(eq(schema.spaces.id, carol.space)),
    );
    // Chunked: no Content-Length, so nothing can be checked up front (security review M3).
    const chunks = function* () {
      for (let i = 0; i < 50; i++) yield Buffer.alloc(100, 1);
    };
    const res = await h.app.inject({
      method: 'PUT',
      url: `/api/v1/files/content?spaceId=${carol.space}&name=big.bin`,
      headers: {
        authorization: `Bearer ${carol.token}`,
        'content-type': 'application/octet-stream',
        'x-forwarded-for': randomIp(),
      },
      payload: Readable.from(chunks()),
    });
    expect(res.statusCode).toBe(507);
    expect(res.headers.connection).toBe('close');
    const list = (await get(carol, `/files?spaceId=${carol.space}`)).json<unknown[]>();
    expect(list).toEqual([]);
    // Within the quota, the same kind of upload works.
    const ok = await h.app.inject({
      method: 'PUT',
      url: `/api/v1/files/content?spaceId=${carol.space}&name=small.bin`,
      headers: {
        authorization: `Bearer ${carol.token}`,
        'content-type': 'application/octet-stream',
        'x-forwarded-for': randomIp(),
      },
      payload: Readable.from([Buffer.alloc(300, 1), Buffer.alloc(300, 2)]),
    });
    expect(ok.statusCode).toBe(201);
  });

  it('uploads, lists and downloads, keeping JSON bytes exactly as sent', async () => {
    const json = '{ "kept": "exactly",   "spacing": true }';
    const res = await upload(alice, 'data.json', json, { type: 'application/json' });
    expect(res.statusCode).toBe(201);
    const { node, version } = res.json<{
      node: { id: string; size: number };
      version: { versionNumber: number };
    }>();
    expect(node.size).toBe(json.length);
    expect(version.versionNumber).toBe(1);

    const list = (await get(alice, `/files?spaceId=${alice.space}`)).json<{ name: string }[]>();
    expect(list.map((n) => n.name)).toContain('data.json');

    const dl = await get(alice, `/files/${node.id}/content`);
    expect(dl.statusCode).toBe(200);
    expect(dl.body).toBe(json);
  });

  it('restores an earlier version over HTTP without losing the later one', async () => {
    const first = (await upload(alice, 'essay.txt', 'v1 text', { type: 'text/plain' })).json<{
      node: { id: string };
      version: { id: string };
    }>();
    await upload(alice, 'essay.txt', 'v2 text', { type: 'text/plain' });
    const restore = await h.app.inject({
      method: 'POST',
      url: `/api/v1/files/${first.node.id}/versions/${first.version.id}/restore`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(restore.statusCode).toBe(201);
    const versions = (await get(alice, `/files/${first.node.id}/versions`)).json<
      { id: string; versionNumber: number }[]
    >();
    expect(versions.map((v) => v.versionNumber)).toEqual([3, 2, 1]);
    expect((await get(alice, `/files/${first.node.id}/content`)).body).toBe('v1 text');
    expect(
      (await get(alice, `/files/${first.node.id}/content?version=${versions[1]!.id}`)).body,
    ).toBe('v2 text');
  });

  it('rejects a body that doesn’t match the declared checksum', async () => {
    const wrong = createHash('sha256').update('something else').digest('hex');
    const res = await upload(alice, 'bad.bin', 'actual', { sha: wrong });
    expect(res.statusCode).toBe(400);
    const list = (await get(alice, `/files?spaceId=${alice.space}`)).json<{ name: string }[]>();
    expect(list.map((n) => n.name)).not.toContain('bad.bin');
  });

  it('serves ranges with 206 and Content-Range', async () => {
    const { node } = (await upload(alice, 'range.txt', 'abcdefghij', { type: 'text/plain' })).json<{
      node: { id: string };
    }>();
    const res = await get(alice, `/files/${node.id}/content`, { range: 'bytes=2-5' });
    expect(res.statusCode).toBe(206);
    expect(res.body).toBe('cdef');
    expect(res.headers['content-range']).toBe('bytes 2-5/10');
    expect(
      (await get(alice, `/files/${node.id}/content`, { range: 'bytes=50-60' })).statusCode,
    ).toBe(416);
  });

  it('sandboxes user content: HTML never renders inline, images may', async () => {
    const html = (
      await upload(alice, 'evil.html', '<script>alert(1)</script>', { type: 'text/html' })
    ).json<{ node: { id: string } }>();
    const res = await get(alice, `/files/${html.node.id}/content?inline=true`);
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toMatch(/^sandbox/);

    const png = (
      await upload(alice, 'pic.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]), { type: 'image/png' })
    ).json<{ node: { id: string } }>();
    const img = await get(alice, `/files/${png.node.id}/content?inline=true`);
    expect(img.headers['content-disposition']).toMatch(/^inline;/);
    expect(img.headers['content-security-policy']).toMatch(/^sandbox/);
  });

  it('keeps the full sandbox on PDFs too (the web app renders them with pdf.js)', async () => {
    const pdf = (await upload(alice, 'doc.pdf', '%PDF-1.4', { type: 'application/pdf' })).json<{
      node: { id: string };
    }>();
    const inline = await get(alice, `/files/${pdf.node.id}/content?inline=true`);
    expect(inline.headers['content-disposition']).toMatch(/^inline;/);
    expect(inline.headers['content-security-policy']).toMatch(/^sandbox;/);
    expect(inline.headers['content-security-policy']).toContain("frame-ancestors 'self'");
  });

  it('encodes non-ASCII names safely in Content-Disposition', async () => {
    const { node } = (
      await upload(alice, 'résumé "final".pdf', 'x', { type: 'application/pdf' })
    ).json<{ node: { id: string } }>();
    const cd = String(
      (await get(alice, `/files/${node.id}/content`)).headers['content-disposition'],
    );
    expect(cd).toContain(`filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22.pdf`);
    expect(cd).toContain('filename="r_sum_ _final_.pdf"');
  });

  it('keeps other people out and checks every write', async () => {
    const { node } = (await upload(alice, 'private.txt', 'mine', { type: 'text/plain' })).json<{
      node: { id: string };
    }>();
    expect((await get(bob, `/files/${node.id}/content`)).statusCode).toBe(404);
    expect((await get(bob, `/files?spaceId=${alice.space}`)).statusCode).toBe(404);
    const intruder = await upload({ ...bob, space: alice.space }, 'planted.txt', 'x');
    expect(intruder.statusCode).toBe(404);
  });

  it('keeps a file’s original modified time when the uploader gives one', async () => {
    const taken = Date.UTC(2019, 6, 4, 12, 30);
    const res = await h.app.inject({
      method: 'PUT',
      url: `/api/v1/files/content?spaceId=${alice.space}&name=old-photo.jpg&modifiedAt=${taken}`,
      headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'image/jpeg' },
      payload: 'jpeg bytes',
    });
    expect(res.statusCode).toBe(201);
    const { node } = res.json<{ node: { id: string; modifiedAt: string; updatedAt: string } }>();
    expect(node.modifiedAt).toBe(new Date(taken).toISOString());
    const listed = (await get(alice, `/files?spaceId=${alice.space}`)).json<
      { id: string; modifiedAt: string; updatedAt: string }[]
    >();
    const item = listed.find((n) => n.id === node.id)!;
    expect(item.modifiedAt).toBe(new Date(taken).toISOString());
    // Without one, Modified is when it arrived.
    const plain = (await upload(alice, 'new-note.txt', 'hi', { type: 'text/plain' })).json<{
      node: { modifiedAt: string; updatedAt: string };
    }>().node;
    expect(plain.modifiedAt).toBe(plain.updatedAt);
  });

  it('refuses cookie-authenticated uploads from another site', async () => {
    const res = await h.app.inject({
      method: 'PUT',
      url: `/api/v1/files/content?spaceId=${alice.space}&name=csrf.txt`,
      headers: { origin: 'https://evil.example', 'content-type': 'text/plain' },
      cookies: { cloud_session: alice.token },
      payload: 'x',
    });
    expect(res.statusCode).toBe(403);
  });

  it('runs the trash lifecycle over HTTP', async () => {
    const folder = await call(h, 'POST', '/files/folders', {
      token: alice.token,
      body: { spaceId: alice.space, name: 'Old stuff' },
    });
    expect(folder.statusCode).toBe(201);
    const id = folder.json<{ id: string }>().id;
    expect((await call(h, 'POST', `/files/${id}/trash`, { token: alice.token })).statusCode).toBe(
      204,
    );
    const trash = (
      await call(h, 'GET', `/files/trash?spaceId=${alice.space}`, { token: alice.token })
    ).json<{ id: string }[]>();
    expect(trash.map((t) => t.id)).toContain(id);
    expect((await call(h, 'POST', `/files/${id}/restore`, { token: alice.token })).statusCode).toBe(
      200,
    );
    expect((await call(h, 'DELETE', `/files/${id}`, { token: alice.token })).statusCode).toBe(400); // not in trash
    await call(h, 'POST', `/files/${id}/trash`, { token: alice.token });
    expect((await call(h, 'DELETE', `/files/${id}`, { token: alice.token })).statusCode).toBe(204);
  });
});
