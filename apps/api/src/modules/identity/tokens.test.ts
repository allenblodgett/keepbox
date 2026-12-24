import { schema, withSystem } from '@keepbox/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  PASSWORD,
  type Harness,
} from '../../../test/harness.ts';
import { requiredScope, scopesAllow } from '../../scopes.ts';

/** Access tokens with scopes, and service accounts (CLOUD-52). */
let h: Harness;
let admin: { token: string; id: string };
let me: { token: string; id: string; space: string; email: string };

const createToken = (session: string, scopes: string[], extra: Record<string, unknown> = {}) =>
  call(h, 'POST', '/auth/tokens', {
    token: session,
    body: { name: 'Backup script', scopes, ...extra },
  });
const tokenFor = async (scopes: string[]) => {
  const res = await createToken(me.token, scopes);
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ token: string; info: { id: string } }>();
};

beforeAll(async () => {
  h = await createHarness();
  const a = await createAdmin(h);
  admin = { token: a.token, id: a.user.id };
  const { email, id } = await createUser(h, admin.token, 'Tess');
  const auth = await login(h, email);
  const spaces = (await call(h, 'GET', '/spaces', { token: auth.token })).json<
    { id: string; kind: string }[]
  >();
  me = { token: auth.token, id, email, space: spaces.find((s) => s.kind === 'personal')!.id };
});
afterAll(() => h.close());

describe('the scope table', () => {
  it('maps every route a token could use, and keeps account security people-only', () => {
    const spec = h.app.swagger() as { paths: Record<string, Record<string, unknown>> };
    const unmapped: string[] = [];
    for (const [path, ops] of Object.entries(spec.paths)) {
      if (
        !path.startsWith('/api/v1/') ||
        path.startsWith('/api/v1/public/') ||
        // Playback links carry their own signed ticket, not a token.
        path.startsWith('/api/v1/play/') ||
        path.startsWith('/api/v1/oauth/') ||
        path.startsWith('/api/v1/wopi/')
      )
        continue;
      for (const method of Object.keys(ops)) {
        const need = requiredScope(method.toUpperCase(), path);
        if (need === null && !path.startsWith('/api/v1/auth/'))
          unmapped.push(`${method.toUpperCase()} ${path}`);
      }
    }
    // A new route that tokens silently can't use shows up here (fail-closed, but on purpose).
    expect(
      unmapped.filter(
        (r) => !r.startsWith('GET /api/v1/setup') && !r.startsWith('POST /api/v1/setup'),
      ),
    ).toEqual([]);
    expect(requiredScope('POST', '/api/v1/auth/password')).toBeNull();
    expect(requiredScope('GET', '/api/v1/auth/session')).toBe('any');
    expect(requiredScope('GET', '/api/v1/files/{id}')).toBe('files:read');
    expect(requiredScope('DELETE', '/api/v1/files/{id}')).toBe('files:write');
  });

  it('lets write scopes include their read scope', () => {
    expect(scopesAllow(['files:write'], 'files:read')).toBe(true);
    expect(scopesAllow(['files:read'], 'files:write')).toBe(false);
    expect(scopesAllow(['photos:write'], 'files:read')).toBe(false);
    expect(scopesAllow(['files:read'], null)).toBe(false);
  });
});

describe('personal access tokens', () => {
  it('reach only what their scopes allow', async () => {
    const { token } = await tokenFor(['files:read']);
    expect(token).toMatch(/^cloud_pat_[A-Za-z0-9_-]{40,}$/);
    expect((await call(h, 'GET', '/auth/session', { token })).statusCode).toBe(200);
    expect((await call(h, 'GET', `/files?spaceId=${me.space}`, { token })).statusCode).toBe(200);
    const write = await call(h, 'POST', '/files/folders', {
      token,
      body: { spaceId: me.space, name: 'Nope' },
    });
    expect(write.statusCode).toBe(403);
    expect(write.json<{ title: string }>().title).toMatch(/needs the “files:write” scope/);
    expect((await call(h, 'GET', '/media/timeline', { token })).statusCode).toBe(403);
    // Account security is for people: tokens can't make tokens or change passwords.
    expect((await createToken(token, ['files:read'])).statusCode).toBe(403);
    expect(
      (
        await call(h, 'POST', '/auth/password', {
          token,
          body: { currentPassword: PASSWORD, newPassword: 'x'.repeat(12) },
        })
      ).statusCode,
    ).toBe(403);

    const writer = await tokenFor(['files:write']);
    expect(
      (
        await call(h, 'POST', '/files/folders', {
          token: writer.token,
          body: { spaceId: me.space, name: 'Via token' },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (await call(h, 'GET', `/files?spaceId=${me.space}`, { token: writer.token })).statusCode,
    ).toBe(200);
  });

  it('are listed apart from sessions, and stop working when revoked or expired', async () => {
    const { token, info } = await tokenFor(['activity:read']);
    const listed = (await call(h, 'GET', '/auth/tokens', { token: me.token })).json<
      { id: string; scopes: string[] }[]
    >();
    expect(listed.find((t) => t.id === info.id)?.scopes).toEqual(['activity:read']);
    const sessions = (await call(h, 'GET', '/auth/sessions', { token: me.token })).json<
      { id: string }[]
    >();
    expect(sessions.map((s) => s.id)).not.toContain(info.id);

    expect(
      (await call(h, 'DELETE', `/auth/tokens/${info.id}`, { token: me.token })).statusCode,
    ).toBe(204);
    expect((await call(h, 'GET', '/activity', { token })).statusCode).toBe(401);

    const old = await tokenFor(['activity:read']);
    await withSystem(h.db.db, (tx) =>
      tx
        .update(schema.sessions)
        .set({ expiresAt: sql`now() - interval '1 minute'` })
        .where(eq(schema.sessions.id, old.info.id)),
    );
    expect((await call(h, 'GET', '/activity', { token: old.token })).statusCode).toBe(401);
  });

  it('need a recent sign-in, a limited lifetime, and admin rights for the admin scope', async () => {
    expect((await createToken(me.token, ['admin'])).statusCode).toBe(403);
    expect((await createToken(me.token, ['files:read'], { expiresInDays: null })).statusCode).toBe(
      400,
    );
    expect((await createToken(me.token, [])).statusCode).toBe(400);
    const adminToken = await call(h, 'POST', '/auth/tokens', {
      token: admin.token,
      body: { name: 'Admin script', scopes: ['admin'] },
    });
    expect(adminToken.statusCode).toBe(201);
    expect(
      (await call(h, 'GET', '/admin/users', { token: adminToken.json<{ token: string }>().token }))
        .statusCode,
    ).toBe(200);

    const stale = await login(h, me.email);
    await withSystem(h.db.db, (tx) =>
      tx
        .update(schema.sessions)
        .set({ authenticatedAt: sql`now() - interval '1 hour'` })
        .where(eq(schema.sessions.id, stale.session.id)),
    );
    const res = await createToken(stale.token, ['files:read']);
    expect(res.statusCode).toBe(403);
    expect(res.json<{ title: string }>().title).toMatch(/sign in again/);
  });

  it('don’t idle out when used (only browsers do)', async () => {
    const { token, info } = await tokenFor(['files:read']);
    await withSystem(h.db.db, (tx) =>
      tx
        .update(schema.sessions)
        .set({ lastSeenAt: sql`now() - interval '1 hour'` })
        .where(eq(schema.sessions.id, info.id)),
    );
    expect((await call(h, 'GET', '/auth/session', { token })).statusCode).toBe(200);
    const [row] = await withSystem(h.db.db, (tx) =>
      tx.select().from(schema.sessions).where(eq(schema.sessions.id, info.id)),
    );
    expect(row!.lastSeenAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(row!.idleExpiresAt.getTime()).toBe(row!.expiresAt.getTime());
  });

  it('keep working after a password change', async () => {
    const { token } = await tokenFor(['files:read']);
    const fresh = await login(h, me.email);
    const changed = await call(h, 'POST', '/auth/password', {
      token: fresh.token,
      body: { currentPassword: PASSWORD, newPassword: PASSWORD },
    });
    expect([200, 204]).toContain(changed.statusCode);
    expect((await call(h, 'GET', '/auth/session', { token })).statusCode).toBe(200);
    me.token = (await login(h, me.email)).token;
  });
});

describe('service accounts', () => {
  it('are made by administrators, share like people, and have no password', async () => {
    const created = await call(h, 'POST', '/admin/service-accounts', {
      token: admin.token,
      body: { name: 'Nightly backup' },
    });
    expect(created.statusCode).toBe(201);
    const sa = created.json<{ id: string; email: string }>();
    expect(sa.email).toMatch(/@service\.invalid$/);
    // Nobody else can make tokens for it; administrators can, without expiry.
    expect(
      (
        await call(h, 'POST', `/admin/service-accounts/${sa.id}/tokens`, {
          token: me.token,
          body: { name: 'x', scopes: ['files:read'] },
        })
      ).statusCode,
    ).toBe(403);
    const t = await call(h, 'POST', `/admin/service-accounts/${sa.id}/tokens`, {
      token: admin.token,
      body: { name: 'NAS', scopes: ['files:read'], expiresInDays: null },
    });
    expect(t.statusCode, t.body).toBe(201);
    const { token, info } = t.json<{ token: string; info: { expiresAt: string | null } }>();
    expect(info.expiresAt).toBeNull();

    // Tess shares a folder with it; the token can read it.
    const folder = (
      await call(h, 'POST', '/files/folders', {
        token: me.token,
        body: { spaceId: me.space, name: 'To back up' },
      })
    ).json<{ id: string }>().id;
    await call(h, 'POST', `/access/files.node/${folder}`, {
      token: me.token,
      body: { principalType: 'user', principalId: sa.id, role: 'viewer' },
    });
    expect(
      (await call(h, 'GET', `/files?spaceId=${me.space}&parentId=${folder}`, { token })).statusCode,
    ).toBe(200);

    // No password: password sign-in is impossible.
    expect(
      (await call(h, 'POST', '/auth/login', { body: { email: sa.email, password: PASSWORD } }))
        .statusCode,
    ).toBe(401);
    const listed = (await call(h, 'GET', '/admin/service-accounts', { token: admin.token })).json<
      { id: string; tokens: unknown[] }[]
    >();
    expect(listed.find((a) => a.id === sa.id)?.tokens).toHaveLength(1);
  });
});
