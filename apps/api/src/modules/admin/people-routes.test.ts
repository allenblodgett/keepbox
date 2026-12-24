import { schema, withSystem } from '@keepbox/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  PASSWORD,
  uniqueEmail,
  type Harness,
} from '../../../test/harness.ts';

let h: Harness;
let admin: { token: string; id: string };

interface Person {
  id: string;
  email: string;
  isAdmin: boolean;
  status: string;
  mustChangePassword: boolean;
  space: { id: string; quotaBytes: number | null; storagePool: string | null } | null;
}

const people = async (q?: string) =>
  (
    await call(h, 'GET', `/admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`, {
      token: admin.token,
    })
  ).json<Person[]>();
const auditFor = async (id: string) =>
  (
    await withSystem(h.db.db, (tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.resourceId, id)),
    )
  ).map((e) => e.action);

beforeAll(async () => {
  h = await createHarness();
  const a = await createAdmin(h);
  const me = (await call(h, 'GET', '/auth/session', { token: a.token })).json<{
    user: { id: string };
  }>();
  admin = { token: a.token, id: me.user.id };
});
afterAll(() => h.close());

describe('Admin → People', () => {
  it('creates an account with a temporary password that must be changed before anything else', async () => {
    const email = uniqueEmail('temp');
    const res = await call(h, 'POST', '/admin/users', {
      token: admin.token,
      body: { email, displayName: 'Temp Person' },
    });
    expect(res.statusCode).toBe(201);
    const { temporaryPassword, mustChangePassword, id } = res.json<{
      temporaryPassword: string;
      mustChangePassword: boolean;
      id: string;
    }>();
    expect(temporaryPassword).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
    expect(mustChangePassword).toBe(true);

    const { token } = await login(h, email, temporaryPassword);
    // Only the session and the password change are reachable.
    expect((await call(h, 'GET', '/spaces', { token })).statusCode).toBe(403);
    expect(
      (await call(h, 'GET', '/auth/session', { token })).json<{
        user: { mustChangePassword: boolean };
      }>().user.mustChangePassword,
    ).toBe(true);
    const changed = await call(h, 'POST', '/auth/password', {
      token,
      body: { currentPassword: temporaryPassword, newPassword: PASSWORD },
    });
    expect(changed.statusCode).toBe(200);
    const fresh = changed.json<{ token: string }>().token;
    expect((await call(h, 'GET', '/spaces', { token: fresh })).statusCode).toBe(200);
    expect(await auditFor(id)).toContain('user.created');
  });

  it('lists and searches everyone, with their space and groups', async () => {
    const { email } = await createUser(h, admin.token, 'findme');
    const found = await people('findme');
    expect(found.map((p) => p.email)).toEqual([email]);
    expect(found[0]!.space).not.toBeNull();
    expect(
      (await call(h, 'GET', '/admin/users', { token: (await login(h, email)).token })).statusCode,
    ).toBe(403);
  });

  it('disables (ending sessions) and re-enables an account', async () => {
    const { email, id } = await createUser(h, admin.token, 'disable');
    const { token } = await login(h, email);
    const res = await call(h, 'PATCH', `/admin/users/${id}`, {
      token: admin.token,
      body: { status: 'disabled' },
    });
    expect(res.json<Person>().status).toBe('disabled');
    expect((await call(h, 'GET', '/spaces', { token })).statusCode).toBe(401);
    expect(
      (await call(h, 'POST', '/auth/login', { body: { email, password: PASSWORD } })).statusCode,
    ).toBe(401);
    await call(h, 'PATCH', `/admin/users/${id}`, {
      token: admin.token,
      body: { status: 'active' },
    });
    expect(
      (await call(h, 'POST', '/auth/login', { body: { email, password: PASSWORD } })).statusCode,
    ).toBe(200);
    expect(await auditFor(id)).toEqual(expect.arrayContaining(['user.disabled', 'user.enabled']));
  });

  it('never leaves the installation without an active administrator', async () => {
    // Demote every other admin so this test's admin is the last one.
    await withSystem(h.db.db, (tx) =>
      tx.update(schema.users).set({ isAdmin: false }).where(eq(schema.users.isAdmin, true)),
    );
    await withSystem(h.db.db, (tx) =>
      tx.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, admin.id)),
    );
    expect(
      (
        await call(h, 'PATCH', `/admin/users/${admin.id}`, {
          token: admin.token,
          body: { isAdmin: false },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await call(h, 'PATCH', `/admin/users/${admin.id}`, {
          token: admin.token,
          body: { status: 'disabled' },
        })
      ).statusCode,
    ).toBe(409);

    const { id } = await createUser(h, admin.token, 'second-admin');
    await call(h, 'PATCH', `/admin/users/${id}`, { token: admin.token, body: { isAdmin: true } });
    const demoted = await call(h, 'PATCH', `/admin/users/${id}`, {
      token: admin.token,
      body: { isAdmin: false },
    });
    expect(demoted.json<Person>().isAdmin).toBe(false);
  });

  it('resets a password to a temporary one and signs the person out everywhere', async () => {
    const { email, id } = await createUser(h, admin.token, 'reset');
    const { token } = await login(h, email);
    const { temporaryPassword } = (
      await call(h, 'POST', `/admin/users/${id}/reset-password`, { token: admin.token })
    ).json<{ temporaryPassword: string }>();
    expect((await call(h, 'GET', '/spaces', { token })).statusCode).toBe(401);
    expect(
      (await call(h, 'POST', '/auth/login', { body: { email, password: PASSWORD } })).statusCode,
    ).toBe(401);
    const again = await login(h, email, temporaryPassword);
    expect(again.user.mustChangePassword).toBe(true);
  });

  it('disconnects OAuth apps on reset password, reset two-step and disable, for good', async () => {
    const grantFor = async (userId: string) =>
      withSystem(h.db.db, async (tx) => {
        const [client] = await tx
          .insert(schema.oauthClients)
          .values({
            clientId: `test-${userId}-${Math.random()}`,
            name: 'Some MCP client',
            redirectUris: ['https://client.example/cb'],
            registration: 'dynamic',
          })
          .returning();
        const [grant] = await tx
          .insert(schema.oauthGrants)
          .values({ clientId: client!.id, userId, scopes: ['files:read'] })
          .returning();
        return grant!.id;
      });
    const grant = async (id: string) =>
      (
        await withSystem(h.db.db, (tx) =>
          tx.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.id, id)),
        )
      )[0]!;

    const { id } = await createUser(h, admin.token, 'grants');
    for (const [action, reason] of [
      [
        () => call(h, 'POST', `/admin/users/${id}/reset-password`, { token: admin.token }),
        'password_reset_by_admin',
      ],
      [
        () => call(h, 'POST', `/admin/users/${id}/reset-mfa`, { token: admin.token }),
        'mfa_reset_by_admin',
      ],
      [
        () =>
          call(h, 'PATCH', `/admin/users/${id}`, {
            token: admin.token,
            body: { status: 'disabled' },
          }),
        'disabled_by_admin',
      ],
    ] as const) {
      const g = await grantFor(id);
      expect((await action()).statusCode).toBeLessThan(300);
      expect(await grant(g)).toMatchObject({ revokeReason: reason });
      expect((await grant(g)).revokedAt).not.toBeNull();
    }
    // Enabling the account again doesn't bring the apps back.
    const last = (
      await withSystem(h.db.db, (tx) =>
        tx.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.userId, id)),
      )
    ).map((g) => g.id);
    await call(h, 'PATCH', `/admin/users/${id}`, {
      token: admin.token,
      body: { status: 'active' },
    });
    for (const g of last) expect((await grant(g)).revokedAt).not.toBeNull();
  });

  it('sets a person’s quota and storage pool on their personal space', async () => {
    const { id } = await createUser(h, admin.token, 'quota');
    const res = await call(h, 'PATCH', `/admin/users/${id}`, {
      token: admin.token,
      body: { quotaBytes: 5 * 1024 ** 3, storagePool: 'default' },
    });
    expect(res.json<Person>().space).toMatchObject({
      quotaBytes: 5 * 1024 ** 3,
      storagePool: 'default',
    });
    expect(
      (
        await call(h, 'PATCH', `/admin/users/${id}`, {
          token: admin.token,
          body: { storagePool: 'nope' },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('deletes a person, but not the only owner of a team space', async () => {
    const { email, id } = await createUser(h, admin.token, 'leaving');
    const { token } = await login(h, email);
    const space = (
      await call(h, 'POST', '/spaces', { token, body: { name: 'Leaver’s team' } })
    ).json<{ id: string }>();
    expect((await call(h, 'DELETE', `/admin/users/${id}`, { token: admin.token })).statusCode).toBe(
      409,
    );
    await call(h, 'PUT', `/spaces/${space.id}/members`, {
      token: admin.token,
      body: { principalType: 'user', principalId: admin.id, role: 'owner' },
    });
    // A public link they made on a team-space folder (once the space allows them)…
    expect(
      (
        await call(h, 'PATCH', `/spaces/${space.id}/sharing`, {
          token,
          body: { links: true },
        })
      ).statusCode,
    ).toBe(200);
    const folder = (
      await call(h, 'POST', '/files/folders', {
        token,
        body: { spaceId: space.id, name: 'Shared out' },
      })
    ).json<{ id: string }>();
    const { url } = (
      await call(h, 'POST', '/sharing/links', { token, body: { nodeId: folder.id, scope: 'view' } })
    ).json<{ url: string }>();
    expect((await call(h, 'DELETE', `/admin/users/${id}`, { token: admin.token })).statusCode).toBe(
      204,
    );
    expect(await people(email)).toEqual([]);
    // …stops working, while the folder stays in the team space.
    expect((await call(h, 'GET', `/public/links/${url.split('/s/')[1]!}`)).statusCode).toBe(404);
    const left = (await call(h, 'GET', `/files?spaceId=${space.id}`, { token: admin.token })).json<
      { name: string }[]
    >();
    expect(left.map((n) => n.name)).toContain('Shared out');
    expect(
      (await call(h, 'DELETE', `/admin/users/${admin.id}`, { token: admin.token })).statusCode,
    ).toBe(409);
  });
});

describe('team spaces and groups over HTTP', () => {
  it('lets an owner rename, list and delete a team space; administrators can manage any', async () => {
    const { email } = await createUser(h, admin.token, 'owner');
    const { token } = await login(h, email);
    const { id } = (await call(h, 'POST', '/spaces', { token, body: { name: 'Design' } })).json<{
      id: string;
    }>();
    expect(
      (await call(h, 'PATCH', `/spaces/${id}`, { token, body: { name: 'Design team' } }))
        .statusCode,
    ).toBe(204);
    const detail = (await call(h, 'GET', `/spaces/${id}`, { token })).json<{
      name: string;
      canManage: boolean;
      members: unknown[];
    }>();
    expect(detail).toMatchObject({ name: 'Design team', canManage: true });
    expect(detail.members).toHaveLength(1);

    // An administrator who isn't a member can see and manage it.
    const asAdmin = (await call(h, 'GET', `/spaces/${id}`, { token: admin.token })).json<{
      role: string | null;
      canManage: boolean;
    }>();
    expect(asAdmin).toMatchObject({ role: null, canManage: true });
    const listed = (await call(h, 'GET', '/admin/spaces', { token: admin.token })).json<
      { id: string; owners: string[] }[]
    >();
    expect(listed.find((s) => s.id === id)?.owners).toEqual(['owner']);
    expect((await call(h, 'DELETE', `/spaces/${id}`, { token: admin.token })).statusCode).toBe(204);
    expect((await call(h, 'GET', `/spaces/${id}`, { token })).statusCode).toBe(404);
  });

  it('lets administrators manage groups, and members see their group', async () => {
    const { email, id: userId } = await createUser(h, admin.token, 'member');
    const { token } = await login(h, email);
    const g = (
      await call(h, 'POST', '/groups', { token: admin.token, body: { name: `Crew ${Date.now()}` } })
    ).json<{ id: string }>();
    await call(h, 'PUT', `/groups/${g.id}/members/${userId}`, {
      token: admin.token,
      body: { role: 'member' },
    });
    expect(
      (await call(h, 'PATCH', `/groups/${g.id}`, { token, body: { name: 'Mine' } })).statusCode,
    ).toBe(403);
    expect(
      (
        await call(h, 'PATCH', `/groups/${g.id}`, {
          token: admin.token,
          body: { description: 'Field crew' },
        })
      ).statusCode,
    ).toBe(204);
    const groups = (await call(h, 'GET', '/groups', { token })).json<
      { id: string; memberCount: number; isMember: boolean; description: string }[]
    >();
    expect(groups.find((x) => x.id === g.id)).toMatchObject({
      memberCount: 1,
      isMember: true,
      description: 'Field crew',
    });
    expect(
      (await call(h, 'GET', `/groups/${g.id}/members`, { token })).json<unknown[]>(),
    ).toHaveLength(1);
    // The activity log says whose membership changed.
    const membership = (
      await call(h, 'GET', `/admin/audit?category=groups&resourceId=${g.id}`, {
        token: admin.token,
      })
    )
      .json<{ action: string; subjectName: string | null }[]>()
      .find((e) => e.action === 'group.member.set');
    expect(membership?.subjectName).toBe('member');
    expect((await call(h, 'DELETE', `/groups/${g.id}`, { token: admin.token })).statusCode).toBe(
      204,
    );
  });
});

describe('Admin → Activity', () => {
  it('filters the log by category and names who did what to what', async () => {
    const { id } = await createUser(h, admin.token, 'audited');
    await call(h, 'PATCH', `/admin/users/${id}`, {
      token: admin.token,
      body: { displayName: 'Audited Person' },
    });
    const events = (
      await call(h, 'GET', '/admin/audit?category=people&limit=50', { token: admin.token })
    ).json<
      { action: string; actor: { name: string } | null; resourceId: string; resourceName: string }[]
    >();
    expect(events.every((e) => e.action.startsWith('user.'))).toBe(true);
    const mine = events.filter((e) => e.resourceId === id);
    expect(mine.map((e) => e.action)).toEqual(['user.updated', 'user.created']);
    expect(mine[0]).toMatchObject({ actor: { name: 'Admin' }, resourceName: 'Audited Person' });

    // Paging: everything before the newest event.
    const older = (
      await call(
        h,
        'GET',
        `/admin/audit?category=people&before=${encodeURIComponent((await call(h, 'GET', '/admin/audit?category=people&limit=1', { token: admin.token })).json<{ at: string }[]>()[0]!.at)}`,
        {
          token: admin.token,
        },
      )
    ).json<{ resourceId: string }[]>();
    expect(older.some((e) => e.resourceId === id)).toBe(true);
  });
});
