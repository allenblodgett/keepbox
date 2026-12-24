import type { AuthResult } from '@keepbox/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  type Harness,
} from '../../../test/harness.ts';
import { createLogger } from '@keepbox/logger';
import { RealtimeHub, topicResource } from './hub.ts';

let h: Harness;
let adminToken: string;

interface Person {
  id: string;
  auth: AuthResult;
  token: string;
  space: string;
}
async function person(name: string): Promise<Person> {
  const { email, id } = await createUser(h, adminToken, name);
  const auth = await login(h, email);
  const spaces = (await call(h, 'GET', '/spaces', { token: auth.token })).json<
    { id: string; kind: string }[]
  >();
  return { id, auth, token: auth.token, space: spaces.find((s) => s.kind === 'personal')!.id };
}

interface Frame {
  event: string;
  data: Record<string, unknown>;
}
const parse = (text: string): Frame[] =>
  text
    .split('\n\n')
    .map((block) => {
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      return event && data ? { event, data: JSON.parse(data) as Record<string, unknown> } : null;
    })
    .filter((f): f is Frame => f !== null);

/** A connection whose events land in an array. */
function open(p: Person) {
  let text = '';
  let ended = false;
  const id = h.realtime.connect(p.id, p.auth.session.id, {
    write: (chunk) => {
      text += chunk;
    },
    end: () => {
      ended = true;
    },
  })!;
  return {
    id,
    frames: () => parse(text),
    ended: () => ended,
    changed: () =>
      parse(text)
        .filter((f) => f.event === 'change')
        .flatMap((f) => f.data.topics as string[]),
    follow: (topics: string[]) =>
      call(h, 'PUT', `/realtime/${id}/topics`, { token: p.token, body: { topics } }).then((r) =>
        r.json<{ accepted: string[]; denied: string[] }>(),
      ),
  };
}

async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a realtime event');
    await new Promise((r) => setTimeout(r, 20));
  }
}
const settle = () => new Promise((r) => setTimeout(r, 300));

const folder = async (p: Person, name: string, parentId?: string) => {
  const res = await call(h, 'POST', '/files/folders', {
    token: p.token,
    body: { spaceId: p.space, name, ...(parentId && { parentId }) },
  });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json<{ id: string }>().id;
};

let alice: Person;
let bob: Person;

beforeAll(async () => {
  h = await createHarness({ realtime: { coalesceMs: 30 } });
  adminToken = (await createAdmin(h)).token;
  alice = await person('alice');
  bob = await person('bob');
});
afterAll(() => h.close());

describe('topics', () => {
  it('recognises only known topic shapes', () => {
    const id = '0193a8f2-6d4c-7c1e-9a3b-5f2e8d1c4b7a';
    expect(topicResource(`files:${id}:root`)).toEqual({ type: 'authz.space', id });
    expect(topicResource(`files:${id}:${id}`)).toEqual({ type: 'files.node', id });
    expect(topicResource(`album:${id}`)).toEqual({ type: 'media.album', id });
    expect(topicResource('shared')).toBe('self');
    expect(topicResource(`files:${id}`)).toBeNull();
    expect(topicResource(`node:${id}x`)).toBeNull();
    expect(topicResource('access')).toBeNull();
  });
});

describe('event stream over HTTP', () => {
  it('streams hello and changes, and requires a session', async () => {
    const address = await h.app.listen({ port: 0, host: '127.0.0.1' });
    expect((await fetch(`${address}/api/v1/realtime`)).status).toBe(401);

    const controller = new AbortController();
    const res = await fetch(`${address}/api/v1/realtime`, {
      headers: { authorization: `Bearer ${alice.token}` },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const next = async (event: string) => {
      for (;;) {
        const found = parse(text).find((f) => f.event === event);
        if (found) return found;
        const { value, done } = (await reader.read()) as { value?: Uint8Array; done: boolean };
        if (done) throw new Error('stream ended');
        text += decoder.decode(value);
      }
    };
    const hello = await next('hello');
    const connectionId = hello.data.connectionId as string;
    expect(h.realtime.size).toBeGreaterThan(0);

    const follow = await call(h, 'PUT', `/realtime/${connectionId}/topics`, {
      token: alice.token,
      body: { topics: [`files:${alice.space}:root`] },
    });
    expect(follow.json()).toEqual({ accepted: [`files:${alice.space}:root`], denied: [] });
    // Someone else's session can't steer this connection.
    expect(
      (
        await call(h, 'PUT', `/realtime/${connectionId}/topics`, {
          token: bob.token,
          body: { topics: [] },
        })
      ).statusCode,
    ).toBe(404);

    await folder(alice, 'Live');
    const change = await next('change');
    expect(change.data.topics).toEqual([`files:${alice.space}:root`]);

    controller.abort();
    await until(() => h.realtime.size === 0);
  });
});

describe('authorization', () => {
  it('refuses topics the caller cannot see', async () => {
    const c = open(bob);
    const mine = await folder(alice, 'Private');
    const res = await c.follow([
      `files:${alice.space}:root`,
      `files:${alice.space}:${mine}`,
      `trash:${alice.space}`,
      `library:${alice.space}`,
      `node:${mine}`,
      'access',
      'nonsense',
      `files:${bob.space}:root`,
      'shared',
    ]);
    expect(res.accepted.sort()).toEqual([`files:${bob.space}:root`, 'shared'].sort());
    expect(res.denied).toHaveLength(7);

    await folder(alice, 'Still private', mine);
    await settle();
    expect(c.changed()).toEqual([]);
    h.realtime.disconnect(c.id);
  });

  it('drops a topic as soon as access is revoked, and refreshes Shared with me', async () => {
    const shared = await folder(alice, 'Shared with Bob');
    const grant = await call(h, 'POST', `/access/files.node/${shared}`, {
      token: alice.token,
      body: { principalType: 'user', principalId: bob.id, role: 'viewer' },
    });
    expect(grant.statusCode).toBe(200);

    const c = open(bob);
    const topic = `files:${alice.space}:${shared}`;
    expect((await c.follow([topic, 'shared'])).accepted).toHaveLength(2);

    await folder(alice, 'Inside', shared);
    await until(() => c.changed().includes(topic));

    const revoke = await call(
      h,
      'DELETE',
      `/access/grants/${grant.json<{ grantId: string }>().grantId}`,
      {
        token: alice.token,
      },
    );
    expect(revoke.statusCode).toBe(204);
    await until(() => c.frames().some((f) => f.event === 'revoked'));
    expect(c.frames().find((f) => f.event === 'revoked')!.data.topics).toEqual([topic]);
    await until(() => c.changed().includes('shared'));

    // Nothing more arrives for the folder.
    const before = c.changed().length;
    await folder(alice, 'After revoke', shared);
    await settle();
    expect(c.changed().slice(before)).not.toContain(topic);
    h.realtime.disconnect(c.id);
  });
});

describe('change hints', () => {
  it('announces a trashed folder once, not once per item inside', async () => {
    const parent = await folder(alice, 'Big folder');
    const children = await Promise.all([1, 2, 3].map((i) => folder(alice, `Child ${i}`, parent)));
    const c = open(alice);
    await c.follow([
      `files:${alice.space}:root`,
      `trash:${alice.space}`,
      `node:${parent}`,
      ...children.map((id) => `node:${id}`),
    ]);
    expect(
      (await call(h, 'POST', `/files/${parent}/trash`, { token: alice.token })).statusCode,
    ).toBe(204);
    await until(() => c.changed().includes(`trash:${alice.space}`));
    await settle();
    expect(c.changed().sort()).toEqual(
      [`files:${alice.space}:root`, `trash:${alice.space}`, `node:${parent}`].sort(),
    );
    h.realtime.disconnect(c.id);
  });

  it('coalesces a burst of changes into one message', async () => {
    const c = open(alice);
    const target = await folder(alice, 'Burst');
    await c.follow([`files:${alice.space}:${target}`]);
    await Promise.all([1, 2, 3, 4, 5].map((i) => folder(alice, `Item ${i}`, target)));
    await until(() => c.changed().length > 0);
    await settle();
    const changes = c.frames().filter((f) => f.event === 'change');
    expect(changes.length).toBeLessThanOrEqual(2);
    h.realtime.disconnect(c.id);
  });

  it('asks everyone to resync after the database listener reconnects', async () => {
    let onListen: (() => void) | undefined;
    const hub = new RealtimeHub(
      h.db.db,
      (_channel, _onNotify, listened) => {
        onListen = listened;
        listened?.();
        return Promise.resolve({ unlisten: () => Promise.resolve() });
      },
      createLogger({ service: 'test', level: 'silent' }),
    );
    await hub.start();
    let text = '';
    hub.connect(alice.id, alice.auth.session.id, { write: (c) => void (text += c), end: () => {} });
    expect(parse(text).map((f) => f.event)).toEqual(['hello']);
    onListen!(); // the LISTEN connection came back after a drop
    expect(parse(text).map((f) => f.event)).toEqual(['hello', 'resync']);
    await hub.stop();
    expect(parse(text).at(-1)).toEqual({ event: 'bye', data: { reason: 'shutdown' } });
  });
});

describe('sessions', () => {
  it('closes the stream when its session signs out', async () => {
    const { email } = await createUser(h, adminToken, 'carol');
    const auth = await login(h, email);
    const carol = { id: auth.user.id, auth, token: auth.token, space: '' };
    const c = open(carol);
    expect((await call(h, 'POST', '/auth/logout', { token: carol.token })).statusCode).toBe(204);
    await until(() => c.ended());
    expect(c.frames().at(-1)).toEqual({ event: 'bye', data: { reason: 'signed-out' } });
  });

  it('limits open streams per account', () => {
    const ids: string[] = [];
    for (;;) {
      const id = h.realtime.connect(bob.id, bob.auth.session.id, {
        write: () => {},
        end: () => {},
      });
      if (!id) break;
      ids.push(id);
    }
    expect(ids.length).toBeGreaterThan(0);
    expect(h.realtime.hasRoom(bob.id)).toBe(false);
    for (const id of ids) h.realtime.disconnect(id);
    expect(h.realtime.hasRoom(bob.id)).toBe(true);
  });
});
