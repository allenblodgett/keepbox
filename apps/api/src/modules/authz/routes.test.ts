import { schema, withPrincipal } from '@keepbox/db';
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
}
async function person(name: string): Promise<Person> {
  const { email, id } = await createUser(h, adminToken, name);
  return { id, token: (await login(h, email)).token };
}

/** Until the files API exists (CLOUD-3), folders are created directly as the user. */
async function folder(owner: Person, name: string) {
  return withPrincipal(h.db.db, owner.id, async (tx) => {
    const [space] = await tx.select().from(schema.spaces);
    const [n] = await tx
      .insert(schema.nodes)
      .values({ spaceId: space!.id, kind: 'folder', name })
      .returning({ id: schema.nodes.id });
    return n!.id;
  });
}

beforeAll(async () => {
  h = await createHarness();
  adminToken = (await createAdmin(h)).token;
});
afterAll(() => h.close());

describe('sharing over HTTP', () => {
  it('shares a folder, shows who has access, and revokes immediately', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const id = await folder(alice, 'Holiday');

    const share = await call(h, 'POST', `/access/files.node/${id}`, {
      token: alice.token,
      body: { principalType: 'user', principalId: bob.id, role: 'viewer' },
    });
    expect(share.statusCode).toBe(200);
    const { grantId } = share.json<{ grantId: string }>();

    const list = await call(h, 'GET', `/access/files.node/${id}`, { token: alice.token });
    expect(list.json<{ name: string; role: string }[]>().map((e) => [e.name, e.role])).toEqual([
      ['alice', 'owner'],
      ['bob', 'viewer'],
    ]);

    // Bob can preview (token minted) but not see the access list.
    const token = await call(h, 'POST', '/tokens', {
      token: bob.token,
      body: { resourceType: 'files.node', resourceId: id, action: 'preview' },
    });
    expect(token.statusCode).toBe(200);
    expect(
      (await call(h, 'GET', `/access/files.node/${id}`, { token: bob.token })).statusCode,
    ).toBe(403);

    expect(
      (await call(h, 'DELETE', `/access/grants/${grantId}`, { token: alice.token })).statusCode,
    ).toBe(204);
    const after = await call(h, 'POST', '/tokens', {
      token: bob.token,
      body: { resourceType: 'files.node', resourceId: id, action: 'preview' },
    });
    expect(after.statusCode).toBe(404);
  });

  it('answers 404 for resources you have no access to, and 403 for actions above your role', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const carol = await person('carol');
    const id = await folder(alice, 'Private');

    const stranger = await call(h, 'POST', `/access/files.node/${id}`, {
      token: carol.token,
      body: { principalType: 'user', principalId: carol.id, role: 'owner' },
    });
    expect(stranger.statusCode).toBe(404);

    await call(h, 'POST', `/access/files.node/${id}`, {
      token: alice.token,
      body: { principalType: 'user', principalId: bob.id, role: 'viewer' },
    });
    const viewerShares = await call(h, 'POST', `/access/files.node/${id}`, {
      token: bob.token,
      body: { principalType: 'user', principalId: carol.id, role: 'viewer' },
    });
    expect(viewerShares.statusCode).toBe(403);
  });

  it('rejects unknown resource types and malformed IDs before touching the database', async () => {
    const alice = await person('alice');
    expect(
      (
        await call(h, 'GET', '/access/identity.users/00000000-0000-0000-0000-000000000000', {
          token: alice.token,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await call(h, 'GET', '/access/files.node/not-a-uuid', { token: alice.token })).statusCode,
    ).toBe(400);
  });

  it('requires a signed-in user', async () => {
    expect((await call(h, 'GET', '/spaces')).statusCode).toBe(401);
  });
});

describe('spaces and groups over HTTP', () => {
  it('creates a team space, adds a group, and lists spaces per member', async () => {
    const alice = await person('alice');
    const carol = await person('carol');

    const group = await call(h, 'POST', '/groups', {
      token: adminToken,
      body: { name: `design-${Date.now()}` },
    });
    expect(group.statusCode).toBe(201);
    const groupId = group.json<{ id: string }>().id;
    expect(
      (await call(h, 'POST', '/groups', { token: alice.token, body: { name: 'mine' } })).statusCode,
    ).toBe(403);
    expect(
      (
        await call(h, 'PUT', `/groups/${groupId}/members/${carol.id}`, {
          token: adminToken,
          body: {},
        })
      ).statusCode,
    ).toBe(204);

    const space = await call(h, 'POST', '/spaces', {
      token: alice.token,
      body: { name: 'Marketing' },
    });
    expect(space.statusCode).toBe(201);
    const spaceId = space.json<{ id: string }>().id;
    const add = await call(h, 'PUT', `/spaces/${spaceId}/members`, {
      token: alice.token,
      body: { principalType: 'group', principalId: groupId, role: 'viewer' },
    });
    expect(add.statusCode).toBe(204);

    const carolSpaces = (await call(h, 'GET', '/spaces', { token: carol.token })).json<
      { id: string; kind: string; role: string }[]
    >();
    expect(carolSpaces.find((s) => s.id === spaceId)?.role).toBe('viewer');
    expect(carolSpaces.filter((s) => s.kind === 'personal')).toHaveLength(1);

    // Carol leaves the group and loses the space at once.
    expect(
      (await call(h, 'DELETE', `/groups/${groupId}/members/${carol.id}`, { token: carol.token }))
        .statusCode,
    ).toBe(204);
    const afterLeaving = (await call(h, 'GET', '/spaces', { token: carol.token })).json<
      { id: string }[]
    >();
    expect(afterLeaving.map((s) => s.id)).not.toContain(spaceId);
  });

  it('finds people to share with, without exposing more than name and email', async () => {
    const alice = await person('alice');
    await person('zebedee');
    const res = await call(h, 'GET', '/directory/users?q=zebed', { token: alice.token });
    expect(res.statusCode).toBe(200);
    const found = res.json<Record<string, unknown>[]>();
    expect(found.length).toBeGreaterThan(0);
    expect(Object.keys(found[0]!).sort()).toEqual(['displayName', 'email', 'id']);
    expect((await call(h, 'GET', '/directory/users?q=z', { token: alice.token })).statusCode).toBe(
      400,
    );
    expect(
      (await call(h, 'GET', '/directory/users?q=%25%25', { token: alice.token })).json(),
    ).toEqual([]);
  });
});
