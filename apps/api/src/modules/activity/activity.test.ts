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
  const auth = await login(h, email);
  const spaces = (await call(h, 'GET', '/spaces', { token: auth.token })).json<
    { id: string; kind: string }[]
  >();
  return { id, token: auth.token, space: spaces.find((s) => s.kind === 'personal')!.id };
}

interface Item {
  id: string;
  action: string;
  actor: { kind: string; name?: string; you?: boolean };
  item: { id: string; name: string; kind: string; available: boolean };
  parent: { id: string; name: string } | null;
  data: Record<string, unknown>;
  count: number;
}
const feed = async (p: Person, query = '', nodeId?: string) => {
  const res = await call(h, 'GET', `/activity${nodeId ? `/files/${nodeId}` : ''}${query}`, {
    token: p.token,
  });
  if (res.statusCode !== 200) throw new Error(`${res.statusCode} ${res.body}`);
  return res.json<{ items: Item[]; nextCursor: string | null }>();
};
const summary = (items: Item[]) => items.map((i) => `${i.action} ${i.item.name}`);

const folder = async (p: Person, name: string, parentId?: string) => {
  const res = await call(h, 'POST', '/files/folders', {
    token: p.token,
    body: { spaceId: p.space, name, ...(parentId && { parentId }) },
  });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json<{ id: string }>().id;
};
const upload = async (p: Person, name: string, body: string, parentId?: string) => {
  const qs = new URLSearchParams({ spaceId: p.space, name, ...(parentId && { parentId }) });
  const res = await h.app.inject({
    method: 'PUT',
    url: `/api/v1/files/content?${qs.toString()}`,
    headers: { authorization: `Bearer ${p.token}`, 'content-type': 'text/plain' },
    payload: body,
  });
  if (res.statusCode !== 201 && res.statusCode !== 200) throw new Error(res.body);
  return res.json<{ node: { id: string } }>().node.id;
};

let alice: Person;
let bob: Person;

beforeAll(async () => {
  h = await createHarness();
  adminToken = (await createAdmin(h)).token;
  alice = await person('Alice');
  bob = await person('Bob');
});
afterAll(() => h.close());

describe('recording', () => {
  it('records each change once, with who did it, whatever the path', async () => {
    const project = await folder(alice, 'Project');
    const archive = await folder(alice, 'Archive');
    const notes = await upload(alice, 'notes.txt', 'v1', project);
    await upload(alice, 'notes.txt', 'v2', project);
    await upload(alice, 'notes.txt', 'v3', project); // saves within minutes count once
    const renamed0 = await call(h, 'PATCH', `/files/${notes}`, {
      token: alice.token,
      body: { name: 'minutes.txt' },
    });
    expect(renamed0.statusCode, renamed0.body).toBe(200);
    const moved0 = await call(h, 'PATCH', `/files/${notes}`, {
      token: alice.token,
      body: { parentId: archive },
    });
    expect(moved0.statusCode, moved0.body).toBe(200);

    const items = (await feed(alice, '?limit=10')).items;
    expect(summary(items).slice(0, 6)).toEqual([
      'moved minutes.txt',
      'renamed minutes.txt',
      'updated notes.txt',
      'created notes.txt',
      'created Archive',
      'created Project',
    ]);
    const [moved, renamed, updated] = items;
    expect(moved).toMatchObject({
      actor: { kind: 'user', name: 'Alice', you: true },
      parent: { id: archive, name: 'Archive' },
      data: { fromParentName: 'Project' },
    });
    expect(renamed!.data).toEqual({ from: 'notes.txt' });
    expect(updated!.count).toBe(2);
  });

  it('records a trashed folder once, then its restore and permanent deletion', async () => {
    const box = await folder(alice, 'Old box');
    await folder(alice, 'Inside 1', box);
    await folder(alice, 'Inside 2', box);
    await call(h, 'POST', `/files/${box}/trash`, { token: alice.token });
    await call(h, 'POST', `/files/${box}/restore`, { token: alice.token });
    await call(h, 'POST', `/files/${box}/trash`, { token: alice.token });
    await call(h, 'DELETE', `/files/${box}`, { token: alice.token });
    const items = summary((await feed(alice, '?limit=4')).items);
    expect(items).toEqual([
      'deleted Old box',
      'trashed Old box',
      'restored Old box',
      'trashed Old box',
    ]);
    // The deleted item can't be opened any more.
    expect((await feed(alice, '?limit=1')).items[0]!.item.available).toBe(false);
  });

  it('attributes uploads through a file-drop link to the link', async () => {
    const drop = await folder(alice, 'Drop box');
    const { url } = (
      await call(h, 'POST', '/sharing/links', {
        token: alice.token,
        body: { nodeId: drop, scope: 'upload' },
      })
    ).json<{ url: string }>();
    const token = url.split('/s/')[1]!;
    const ip = randomIp();
    const jar: Record<string, string> = {};
    for (const [method, path, payload, type] of [
      ['POST', '/open', '{}', 'application/json'],
      ['PUT', '/upload?name=guest.txt', 'hello', 'text/plain'],
    ] as const) {
      const res = await h.app.inject({
        method,
        url: `/api/v1/public/links/${token}${path}`,
        headers: { 'x-forwarded-for': ip, origin: 'http://cloud.test', 'content-type': type },
        cookies: jar,
        payload,
      });
      for (const c of res.cookies) jar[c.name] = c.value;
    }
    const items = (await feed(alice, '', drop)).items;
    expect(items.map((i) => `${i.action} ${i.item.name} by ${i.actor.kind}`)).toEqual([
      'created guest.txt by link',
      'link_created Drop box by user',
      'created Drop box by user',
    ]);
  });
});

describe('who sees what', () => {
  it('shows people what happens in what’s shared with them, and nothing else', async () => {
    const shared = await folder(alice, 'Shared plans');
    const secret = await folder(alice, 'Secret plans');
    const res = await call(h, 'POST', `/access/files.node/${shared}`, {
      token: alice.token,
      body: { principalType: 'user', principalId: bob.id, role: 'commenter' },
    });
    const grantId = res.json<{ grantId: string }>().grantId;
    await upload(alice, 'budget.txt', 'numbers', shared);
    await upload(alice, 'hidden.txt', 'nope', secret);
    await call(h, 'POST', `/comments/files.node/${shared}`, {
      token: bob.token,
      body: { body: `Thanks @{${alice.id}}!` },
    });

    const bobs = (await feed(bob)).items;
    expect(summary(bobs)).toEqual([
      'commented Shared plans',
      'created budget.txt',
      'shared Shared plans',
      'created Shared plans',
    ]);
    expect(bobs.find((i) => i.action === 'shared')!.data).toMatchObject({
      principalName: 'Bob',
      you: true,
      role: 'commenter',
    });
    expect(bobs[0]!.data.excerpt).toBe('Thanks @Alice!');
    expect(JSON.stringify(bobs)).not.toContain('Secret');

    // Filters.
    expect(summary((await feed(bob, '?who=me')).items)).toEqual(['commented Shared plans']);
    expect(summary((await feed(bob, '?kind=sharing')).items)).toEqual(['shared Shared plans']);
    // Per item: not something you can't see.
    expect(
      (await call(h, 'GET', `/activity/files/${secret}`, { token: bob.token })).statusCode,
    ).toBe(404);

    // Losing access hides the history too.
    await call(h, 'DELETE', `/access/grants/${grantId}`, { token: alice.token });
    expect((await feed(bob)).items).toEqual([]);
    expect(summary((await feed(alice, '?kind=sharing&limit=2')).items)).toEqual([
      'unshared Shared plans',
      'shared Shared plans',
    ]);
  });

  it('pages with a cursor', async () => {
    const first = await feed(alice, '?limit=3');
    expect(first.items).toHaveLength(3);
    expect(first.nextCursor).not.toBeNull();
    const second = await feed(alice, `?limit=3&before=${encodeURIComponent(first.nextCursor!)}`);
    expect(second.items).toHaveLength(3);
    const ids = new Set([...first.items, ...second.items].map((i) => i.id));
    expect(ids.size).toBe(6);
  });
});
