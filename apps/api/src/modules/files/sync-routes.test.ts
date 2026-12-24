import { createHash } from 'node:crypto';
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

async function upload(p: Person, name: string, content: string, parent?: string) {
  const qs = new URLSearchParams({ spaceId: p.space, name, ...(parent && { parentId: parent }) });
  const res = await h.app.inject({
    method: 'PUT',
    url: `/api/v1/files/content?${qs.toString()}`,
    headers: {
      authorization: `Bearer ${p.token}`,
      'content-type': 'text/plain',
      'x-forwarded-for': randomIp(),
    },
    payload: content,
  });
  expect(res.statusCode).toBeLessThan(300);
  return res.json<{ node: { id: string } }>().node.id;
}

async function folder(p: Person, name: string, parentId?: string) {
  const res = await call(h, 'POST', '/files/folders', {
    token: p.token,
    body: { spaceId: p.space, name, ...(parentId && { parentId }) },
  });
  expect(res.statusCode).toBe(201);
  return res.json<{ id: string }>().id;
}

interface SyncNode {
  id: string;
  name: string;
  parentId: string | null;
  sha256: string | null;
}
type Change = { node: SyncNode } | { id: string; deleted: true };

async function tree(p: Person, spaceId: string, rootId?: string) {
  const items: SyncNode[] = [];
  let after: string | null = null;
  let cursor: string | undefined;
  do {
    const qs = new URLSearchParams({
      spaceId,
      limit: '2',
      ...(rootId && { rootId }),
      ...(after && { after }),
    });
    const res = await call(h, 'GET', `/files/sync/tree?${qs.toString()}`, { token: p.token });
    expect(res.statusCode).toBe(200);
    const page = res.json<{ items: SyncNode[]; next: string | null; cursor: string }>();
    cursor ??= page.cursor;
    items.push(...page.items);
    after = page.next;
  } while (after);
  return { items, cursor: cursor ?? '' };
}

async function changes(p: Person, spaceId: string, cursor: string, rootId?: string) {
  const all: Change[] = [];
  let more = true;
  while (more) {
    const qs = new URLSearchParams({ spaceId, cursor, ...(rootId && { rootId }) });
    const res = await call(h, 'GET', `/files/sync/changes?${qs.toString()}`, { token: p.token });
    expect(res.statusCode).toBe(200);
    const page = res.json<{ items: Change[]; cursor: string; more: boolean }>();
    all.push(...page.items);
    cursor = page.cursor;
    more = page.more;
  }
  return { items: all, cursor };
}

const names = (items: Change[]) =>
  items.map((c) => ('node' in c ? c.node.name : `-${c.id}`)).sort();

let alice: Person;
let bob: Person;

beforeAll(async () => {
  h = await createHarness();
  adminToken = (await createAdmin(h)).token;
  alice = await person('alice');
  bob = await person('bob');
});
afterAll(() => h.close());

describe('sync feed (ADR-0042)', () => {
  it('lists a space in pages, then reports each kind of change once', async () => {
    const docs = await folder(alice, 'Docs');
    const a = await upload(alice, 'a.txt', 'one', docs);
    await upload(alice, 'b.txt', 'two', docs);
    const start = await tree(alice, alice.space);
    expect(start.items.map((n) => n.name).sort()).toEqual(['Docs', 'a.txt', 'b.txt']);
    const sha = createHash('sha256').update('one').digest('hex');
    expect(start.items.find((n) => n.id === a)!.sha256).toBe(sha);

    // Nothing new yet.
    expect((await changes(alice, alice.space, start.cursor)).items).toEqual([]);

    // New content, rename, a new file, a move, and a trash.
    await upload(alice, 'a.txt', 'one, edited', docs);
    const c = await upload(alice, 'c.txt', 'three');
    await call(h, 'PATCH', `/files/${c}`, { token: alice.token, body: { name: 'see.txt' } });
    const archive = await folder(alice, 'Archive');
    await call(h, 'PATCH', `/files/${a}`, { token: alice.token, body: { parentId: archive } });
    const b = start.items.find((n) => n.name === 'b.txt')!.id;
    await call(h, 'POST', `/files/${b}/trash`, { token: alice.token });

    const next = await changes(alice, alice.space, start.cursor);
    expect(names(next.items)).toEqual(['Archive', 'a.txt', 'see.txt', `-${b}`].sort());
    const moved = next.items.find((c) => 'node' in c && c.node.id === a) as { node: SyncNode };
    expect(moved.node.parentId).toBe(archive);
    expect(moved.node.sha256).toBe(createHash('sha256').update('one, edited').digest('hex'));

    // Reading again from the new cursor: nothing.
    expect((await changes(alice, alice.space, next.cursor)).items).toEqual([]);
  });

  it('a folder feed sees items arrive and leave, and nothing outside it', async () => {
    const root = await folder(alice, 'Synced');
    const outside = await folder(alice, 'Elsewhere');
    const inside = await upload(alice, 'inside.txt', 'x', root);
    const start = await tree(alice, alice.space, root);
    expect(start.items.map((n) => n.name)).toEqual(['inside.txt']);

    await upload(alice, 'noise.txt', 'y', outside);
    await call(h, 'PATCH', `/files/${inside}`, { token: alice.token, body: { parentId: outside } });
    const incoming = await upload(alice, 'incoming.txt', 'z', outside);
    await call(h, 'PATCH', `/files/${incoming}`, { token: alice.token, body: { parentId: root } });

    const next = await changes(alice, alice.space, start.cursor, root);
    expect(names(next.items)).toEqual(['incoming.txt', `-${inside}`].sort());
  });

  it('shows only what the caller may see, and losing access reads as deleted', async () => {
    const shared = await folder(alice, 'For Bob');
    const file = await upload(alice, 'plan.txt', 'p', shared);
    await upload(alice, 'private.txt', 'secret');

    // Bob can't read Alice's space…
    const denied = await call(h, 'GET', `/files/sync/tree?spaceId=${alice.space}`, {
      token: bob.token,
    });
    expect(denied.statusCode).toBe(404);

    // …but can sync a folder she shares with him.
    const grant = await call(h, 'POST', `/access/files.node/${shared}`, {
      token: alice.token,
      body: { principalType: 'user', principalId: bob.id, role: 'viewer' },
    });
    expect(grant.statusCode).toBeLessThan(300);
    const start = await tree(bob, alice.space, shared);
    expect(start.items.map((n) => n.id)).toEqual([file]);

    await upload(alice, 'plan.txt', 'p2', shared);
    const seen = await changes(bob, alice.space, start.cursor, shared);
    expect(names(seen.items)).toEqual(['plan.txt']);
  });

  it('never skips a change that commits after a later one', async () => {
    const { cursor } = await tree(alice, alice.space);
    // A slow writer starts first and commits last.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const begun = new Promise<void>((r) => (started = r));
    const slow = withSystem(h.db.db, async (tx) => {
      await tx.insert(schema.nodes).values({
        spaceId: alice.space,
        kind: 'folder',
        name: 'slow folder',
      });
      started();
      await gate;
    });
    await begun;
    await folder(alice, 'fast folder');

    // The fast one committed, but reading past it now would skip the slow one.
    const early = await changes(alice, alice.space, cursor);
    expect(names(early.items)).toEqual([]);

    release();
    await slow;
    const late = await changes(alice, alice.space, early.cursor);
    expect(names(late.items)).toEqual(['fast folder', 'slow folder']);
  });

  it('rejects an expired or garbled cursor with 410', async () => {
    const res = await call(
      h,
      'GET',
      `/files/sync/changes?spaceId=${alice.space}&cursor=not-a-cursor`,
      { token: alice.token },
    );
    expect(res.statusCode).toBe(410);
  });
});
