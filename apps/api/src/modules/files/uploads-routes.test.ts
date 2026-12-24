import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  type Harness,
} from '../../../test/harness.ts';

let h: Harness;
let adminToken: string;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const CHUNK = 256 * 1024; // the harness's minimum chunk size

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

interface Status {
  id: string;
  chunkSize: number;
  partCount: number;
  received: number[];
  nextPart: number | null;
  status: string;
}

const putPart = (p: Person, id: string, n: number, data: Buffer, sha256?: string) =>
  h.app.inject({
    method: 'PUT',
    url: `/api/v1/uploads/${id}/parts/${n}`,
    headers: {
      authorization: `Bearer ${p.token}`,
      'content-type': 'application/octet-stream',
      ...(sha256 && { 'x-content-sha256': sha256 }),
    },
    payload: data,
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

describe('resumable uploads over HTTP', () => {
  it('resumes from where the server says, then publishes the verified file', async () => {
    const data = randomBytes(Math.floor(2.5 * CHUNK));
    const start = await call(h, 'POST', '/uploads', {
      token: alice.token,
      body: {
        spaceId: alice.space,
        name: 'video.mov',
        size: data.length,
        sha256: sha(data),
        contentType: 'video/quicktime',
      },
    });
    expect(start.statusCode).toBe(201);
    const s = start.json<Status>();
    expect(s.partCount).toBe(3);
    const part = (n: number) => data.subarray((n - 1) * s.chunkSize, n * s.chunkSize);

    expect((await putPart(alice, s.id, 1, part(1), sha(part(1)))).statusCode).toBe(200);
    // "Reconnect": ask where to continue.
    const resume = (
      await call(h, 'GET', `/uploads/${s.id}`, { token: alice.token })
    ).json<Status>();
    expect(resume.received).toEqual([1]);
    expect(resume.nextPart).toBe(2);
    for (let n = resume.nextPart!; n <= s.partCount; n++) {
      expect((await putPart(alice, s.id, n, part(n))).statusCode).toBe(200);
    }

    const done = await call(h, 'POST', `/uploads/${s.id}/complete`, { token: alice.token });
    expect(done.statusCode).toBe(200);
    const { nodeId } = done.json<{ nodeId: string }>();
    const download = await h.app.inject({
      method: 'GET',
      url: `/api/v1/files/${nodeId}/content`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(sha(download.rawPayload)).toBe(sha(data));
    expect(download.headers['content-type']).toBe('video/quicktime');
  });

  it('rejects a corrupt part (400) and accepts the re-sent one', async () => {
    const data = randomBytes(CHUNK);
    const s = (
      await call(h, 'POST', '/uploads', {
        token: alice.token,
        body: { spaceId: alice.space, name: 'retry.bin', size: data.length },
      })
    ).json<Status>();
    expect((await putPart(alice, s.id, 1, data, sha(Buffer.from('nope')))).statusCode).toBe(400);
    expect((await putPart(alice, s.id, 1, data, sha(data))).statusCode).toBe(200);
    expect(
      (await call(h, 'POST', `/uploads/${s.id}/complete`, { token: alice.token })).statusCode,
    ).toBe(200);
  });

  it('enforces quotas set by an administrator with 507 Insufficient Storage', async () => {
    const carol = await person('carol');
    const set = await call(h, 'PUT', `/admin/spaces/${carol.space}/quota`, {
      token: adminToken,
      body: { quotaBytes: CHUNK },
    });
    expect(set.statusCode).toBe(204);
    expect(
      (
        await call(h, 'PUT', `/admin/spaces/${carol.space}/quota`, {
          token: carol.token,
          body: { quotaBytes: null },
        })
      ).statusCode,
    ).toBe(403);

    const tooBig = await call(h, 'POST', '/uploads', {
      token: carol.token,
      body: { spaceId: carol.space, name: 'huge.bin', size: CHUNK + 1 },
    });
    expect(tooBig.statusCode).toBe(507);
    expect(tooBig.json<{ title: string }>().title).toMatch(/Not enough storage/);

    const usage = (
      await call(h, 'GET', `/spaces/${carol.space}/usage`, { token: carol.token })
    ).json<{ used: number; reserved: number; quota: number | null }>();
    expect(usage).toEqual({ used: 0, reserved: 0, quota: CHUNK });
  });

  it('keeps sessions private, and lists only your own unfinished uploads', async () => {
    const s = (
      await call(h, 'POST', '/uploads', {
        token: alice.token,
        body: { spaceId: alice.space, name: 'secret.bin', size: 10 },
      })
    ).json<Status>();
    expect((await call(h, 'GET', `/uploads/${s.id}`, { token: bob.token })).statusCode).toBe(404);
    expect((await putPart(bob, s.id, 1, randomBytes(10))).statusCode).toBe(404);
    const mine = (await call(h, 'GET', '/uploads', { token: alice.token })).json<
      { id: string }[]
    >();
    const bobs = (await call(h, 'GET', '/uploads', { token: bob.token })).json<{ id: string }[]>();
    expect(mine.map((u) => u.id)).toContain(s.id);
    expect(bobs.map((u) => u.id)).not.toContain(s.id);
    expect((await call(h, 'DELETE', `/uploads/${s.id}`, { token: alice.token })).statusCode).toBe(
      204,
    );
  });
});
