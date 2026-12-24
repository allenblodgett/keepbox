import { schema, withSystem } from '@keepbox/db';
import { eq, sql } from 'drizzle-orm';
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

interface Person {
  id: string;
  token: string;
  space: string;
  sessionId: string;
}
async function person(name: string): Promise<Person> {
  const { email, id } = await createUser(h, adminToken, name);
  const auth = await login(h, email);
  const spaces = (await call(h, 'GET', '/spaces', { token: auth.token })).json<
    { id: string; kind: string }[]
  >();
  return {
    id,
    token: auth.token,
    sessionId: auth.session.id,
    space: spaces.find((s) => s.kind === 'personal')!.id,
  };
}

/** A tab: a realtime connection whose events are collected. */
async function tab(p: Person, topics: string[]) {
  let text = '';
  const id = h.realtime.connect(p.id, p.sessionId, {
    write: (c) => void (text += c),
    end: () => {},
  })!;
  await call(h, 'PUT', `/realtime/${id}/topics`, { token: p.token, body: { topics } });
  return {
    id,
    text: () => text,
    show: (topic: string | null, idle = false) =>
      call(h, 'PUT', `/realtime/${id}/presence`, { token: p.token, body: { topic, idle } }),
    close: () => h.realtime.disconnect(id),
  };
}

const here = async (p: Person, topic: string) => {
  const res = await call(h, 'GET', `/presence?topic=${encodeURIComponent(topic)}`, {
    token: p.token,
  });
  return {
    status: res.statusCode,
    people: res.statusCode === 200 ? res.json<{ name: string; shown: string }[]>() : [],
  };
};
async function until(check: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

let alice: Person;
let bob: Person;
let carol: Person;
let topic: string;

beforeAll(async () => {
  h = await createHarness({ realtime: { coalesceMs: 20 } });
  adminToken = (await createAdmin(h)).token;
  alice = await person('Alice');
  bob = await person('Bob');
  carol = await person('Carol');
  const folder = (
    await call(h, 'POST', '/files/folders', {
      token: alice.token,
      body: { spaceId: alice.space, name: 'Plans' },
    })
  ).json<{ id: string }>().id;
  await call(h, 'POST', `/access/files.node/${folder}`, {
    token: alice.token,
    body: { principalType: 'user', principalId: bob.id, role: 'viewer' },
  });
  topic = `files:${alice.space}:${folder}`;
});
afterAll(() => h.close());

describe('who else is here', () => {
  it('shows others on the same view, live, and only to people who can see it', async () => {
    const a = await tab(alice, [topic]);
    expect((await a.show(topic)).statusCode).toBe(204);
    expect((await here(alice, topic)).people).toEqual([]); // never yourself

    const b = await tab(bob, [topic]);
    await b.show(topic);
    // Alice's tab hears that someone arrived…
    await until(() => a.text().includes(`presence:${topic}`));
    // …and sees who.
    expect((await here(alice, topic)).people).toMatchObject([{ name: 'Bob', shown: 'online' }]);
    expect((await here(bob, topic)).people).toMatchObject([{ name: 'Alice', shown: 'online' }]);
    // Carol can't see the folder, so she can't see who's in it.
    expect((await here(carol, topic)).status).toBe(404);

    // Idle tabs show as away; leaving the view or closing the tab removes you.
    await b.show(topic, true);
    expect((await here(alice, topic)).people).toMatchObject([{ name: 'Bob', shown: 'away' }]);
    b.close();
    await until(async () => (await here(alice, topic)).people.length === 0);
    a.close();
  });

  it('only accepts views the tab follows', async () => {
    const c = await tab(carol, [topic]); // denied: Carol can't see it
    expect((await c.show(topic)).statusCode).toBe(404);
    const b = await tab(bob, []);
    expect(
      (
        await call(h, 'PUT', `/realtime/${b.id}/presence`, {
          token: carol.token,
          body: { topic: null },
        })
      ).statusCode,
    ).toBe(404); // someone else's tab
    c.close();
    b.close();
  });

  it('forgets tabs of an API process that stopped', async () => {
    await withSystem(h.db.db, (tx) =>
      tx.insert(schema.presenceConnections).values({
        connectionId: crypto.randomUUID(),
        userId: carol.id,
        topic,
        seenAt: sql`now() - interval '10 minutes'`,
      }),
    );
    expect((await here(alice, topic)).people).toEqual([]); // stale: not shown
    await h.realtime.sweepPresence();
    const left = await withSystem(h.db.db, (tx) =>
      tx
        .select()
        .from(schema.presenceConnections)
        .where(eq(schema.presenceConnections.userId, carol.id)),
    );
    expect(left).toHaveLength(0);
  });
});

describe('status', () => {
  it('sets availability and a message, shown to others; invisible hides you', async () => {
    const a = await tab(alice, [topic]);
    await a.show(topic);
    const b = await tab(bob, [topic]);
    await b.show(topic);
    await until(() => a.text().includes(`presence:${topic}`));
    await new Promise((r) => setTimeout(r, 100));
    const before = a.text().split(`presence:${topic}`).length;

    const set = await call(h, 'PUT', '/status', {
      token: bob.token,
      body: { availability: 'dnd', message: 'Deep work until 3' },
    });
    expect(set.json()).toMatchObject({
      availability: 'dnd',
      message: 'Deep work until 3',
      shown: 'dnd',
    });
    // Everyone looking at the same view hears about it.
    await until(() => a.text().split(`presence:${topic}`).length > before);
    expect((await here(alice, topic)).people).toMatchObject([
      { name: 'Bob', shown: 'dnd', message: 'Deep work until 3' },
    ]);
    const people = (
      await call(h, 'GET', `/status/people?ids=${bob.id},${carol.id}`, { token: alice.token })
    ).json<{ name: string; shown: string }[]>();
    expect(people.find((p) => p.name === 'Carol')).toMatchObject({ shown: 'offline' });

    await call(h, 'PUT', '/status', { token: bob.token, body: { availability: 'invisible' } });
    expect((await here(alice, topic)).people).toEqual([]);
    expect(
      (await call(h, 'GET', `/status/people?ids=${bob.id}`, { token: alice.token })).json(),
    ).toMatchObject([{ shown: 'offline' }]);
    // Bob still knows he's there.
    expect((await call(h, 'GET', '/status', { token: bob.token })).json()).toMatchObject({
      availability: 'invisible',
    });
    a.close();
    b.close();
  });

  it('clears itself when the chosen time passes', async () => {
    await call(h, 'PUT', '/status', {
      token: carol.token,
      body: {
        availability: 'away',
        message: 'At lunch',
        clearAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    expect((await call(h, 'GET', '/status', { token: carol.token })).json()).toMatchObject({
      availability: 'away',
      message: 'At lunch',
    });
    await withSystem(h.db.db, (tx) =>
      tx
        .update(schema.userStatuses)
        .set({ clearAt: sql`now() - interval '1 minute'` })
        .where(eq(schema.userStatuses.userId, carol.id)),
    );
    expect((await call(h, 'GET', '/status', { token: carol.token })).json()).toMatchObject({
      availability: 'auto',
      message: null,
      clearAt: null,
    });
  });
});
