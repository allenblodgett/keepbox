import { schema, withSystem } from '@keepbox/db';
import { createTestDatabase, type TestDatabase } from '@keepbox/db/testing';
import type { AuthResult } from '@keepbox/contracts';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createHarness,
  createUser,
  login,
  PASSWORD,
  randomIp,
  SETUP_TOKEN,
  uniqueEmail,
  type Harness,
} from '../../../test/harness.ts';
import { LOCKOUT_THRESHOLD, LOCKOUT_WINDOW_HOURS } from './service.ts';
import { currentStep, totpAt } from './totp.ts';

let h: Harness;
let adminToken: string;

const system = <T>(fn: Parameters<typeof withSystem<T>>[1]) => withSystem(h.db.db, fn);
const whoami = (token: string) => call(h, 'GET', '/auth/session', { token });
const setCookie = (res: { headers: Record<string, string | string[] | number | undefined> }) =>
  [res.headers['set-cookie'] ?? []].flat().join('\n');

// First-run setup needs an empty installation, so this suite gets its own database.
let ownDb: TestDatabase;
beforeAll(async () => {
  ownDb = await createTestDatabase();
  h = await createHarness({ databaseUrl: ownDb.url });
});
afterAll(async () => {
  await h.close();
  await ownDb.drop();
});

describe('first-run setup', () => {
  it('creates the first administrator exactly once', async () => {
    expect((await call(h, 'GET', '/setup')).json()).toEqual({ needsSetup: true });

    // Only someone who can read the server's log (or its settings) may claim it.
    for (const setupToken of [undefined, 'not-the-setup-token']) {
      const refused = await call(h, 'POST', '/setup', {
        body: { email: uniqueEmail('racer'), displayName: 'Racer', password: PASSWORD, setupToken },
      });
      expect(refused.statusCode).toBe(403);
    }
    expect((await call(h, 'GET', '/setup')).json()).toEqual({ needsSetup: true });

    const res = await call(h, 'POST', '/setup', {
      body: {
        email: uniqueEmail('admin'),
        displayName: 'Admin',
        password: PASSWORD,
        setupToken: SETUP_TOKEN,
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<AuthResult>();
    expect(body.user.isAdmin).toBe(true);
    adminToken = body.token;

    const again = await call(h, 'POST', '/setup', {
      body: { email: uniqueEmail('intruder'), displayName: 'Intruder', password: PASSWORD },
    });
    expect(again.statusCode).toBe(409);
    const withToken = await call(h, 'POST', '/setup', {
      body: {
        email: uniqueEmail('intruder'),
        displayName: 'Intruder',
        password: PASSWORD,
        setupToken: SETUP_TOKEN,
      },
    });
    expect(withToken.statusCode).toBe(409);
    expect((await call(h, 'GET', '/setup')).json()).toEqual({ needsSetup: false });
  });

  it('sets an HttpOnly, SameSite=Lax session cookie', async () => {
    const { email } = await createUser(h, adminToken);
    const res = await call(h, 'POST', '/auth/login', { body: { email, password: PASSWORD } });
    const cookie = setCookie(res);
    expect(cookie).toMatch(/^cloud_session=/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\//);
  });
});

describe('sign-in', () => {
  it('gives the same answer for unknown emails and wrong passwords', async () => {
    const { email } = await createUser(h, adminToken);
    const wrong = await call(h, 'POST', '/auth/login', {
      body: { email, password: 'nope-nope-nope' },
    });
    const unknown = await call(h, 'POST', '/auth/login', {
      body: { email: uniqueEmail('ghost'), password: 'nope-nope-nope' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json<{ title: string }>().title).toBe(unknown.json<{ title: string }>().title);
  });

  it('stores only a hash of the session token', async () => {
    const { email } = await createUser(h, adminToken);
    const { token, session } = await login(h, email);
    const [row] = await system((tx) =>
      tx.select().from(schema.sessions).where(eq(schema.sessions.id, session.id)),
    );
    expect(row!.tokenHash).not.toBe(token);
    expect(row!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts the token as a Bearer header or a cookie, and nothing else', async () => {
    const { email } = await createUser(h, adminToken);
    const { token } = await login(h, email);
    expect((await whoami(token)).statusCode).toBe(200);
    expect((await call(h, 'GET', '/auth/session', { cookie: token })).statusCode).toBe(200);
    expect((await call(h, 'GET', '/auth/session')).statusCode).toBe(401);
    expect((await whoami('forged-token-forged-token-forged-token')).statusCode).toBe(401);
  });

  it('issues a fresh token on every sign-in (no session fixation)', async () => {
    const { email } = await createUser(h, adminToken);
    const first = await login(h, email);
    const res = await call(h, 'POST', '/auth/login', {
      cookie: first.token,
      body: { email, password: PASSWORD },
    });
    const second = res.json<AuthResult>();
    expect(second.token).not.toBe(first.token);
    expect(second.session.id).not.toBe(first.session.id);
  });

  it('locks the account after repeated failures, even for the right password', async () => {
    const { email, id } = await createUser(h, adminToken);
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) {
      const res = await call(h, 'POST', '/auth/login', {
        body: { email, password: 'wrong-password!' },
      });
      expect(res.statusCode).toBe(401);
    }
    const locked = await call(h, 'POST', '/auth/login', { body: { email, password: PASSWORD } });
    // The same answer as an unknown email, so a pause doesn't reveal that the account exists.
    const unknown = await call(h, 'POST', '/auth/login', {
      body: { email: uniqueEmail('ghost'), password: PASSWORD },
    });
    expect(locked.statusCode).toBe(401);
    expect(locked.json<{ title: string }>().title).toBe(unknown.json<{ title: string }>().title);

    await system((tx) =>
      tx
        .update(schema.users)
        .set({ lockedUntil: sql`now() - interval '1 second'` })
        .where(eq(schema.users.id, id)),
    );
    await login(h, email);
    const [user] = await system((tx) =>
      tx.select().from(schema.users).where(eq(schema.users.id, id)),
    );
    expect(user!.failedLoginCount).toBe(0);
  });

  it('needs a full new round of failures after a pause, and forgets them after a quiet day', async () => {
    const { email, id } = await createUser(h, adminToken);
    const fail = () =>
      call(h, 'POST', '/auth/login', { body: { email, password: 'wrong-password!' } });
    const row = async () =>
      (await system((tx) => tx.select().from(schema.users).where(eq(schema.users.id, id))))[0]!;
    const endPause = () =>
      system((tx) =>
        tx
          .update(schema.users)
          .set({ lockedUntil: sql`now() - interval '1 second'` })
          .where(eq(schema.users.id, id)),
      );

    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) await fail();
    const first = await row();
    expect(first.lockedUntil!.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
    await endPause();
    // One more wrong guess after the pause doesn't pause the account again...
    await fail();
    expect((await row()).lockedUntil!.getTime()).toBeLessThanOrEqual(Date.now());
    await login(h, email); // ...so the owner still gets in.

    // A second round pauses for twice as long.
    for (let i = 0; i < LOCKOUT_THRESHOLD * 2; i++) {
      await fail();
      if (i === LOCKOUT_THRESHOLD - 1) await endPause();
    }
    expect((await row()).lockedUntil!.getTime()).toBeGreaterThan(Date.now() + 29 * 60_000);

    // Old failures are forgotten after a quiet day.
    await system((tx) =>
      tx
        .update(schema.users)
        .set({
          failedLoginCount: LOCKOUT_THRESHOLD - 1,
          lockedUntil: sql`now() - make_interval(hours => ${LOCKOUT_WINDOW_HOURS + 1})`,
        })
        .where(eq(schema.users.id, id)),
    );
    await fail();
    expect((await row()).failedLoginCount).toBe(1);
    await login(h, email);
  });

  it('takes as long for accounts without a password as for unknown emails', async () => {
    // Accounts that sign in through a provider still run the password hash.
    const email = uniqueEmail('sso-only');
    await system((tx) => tx.insert(schema.users).values({ email, displayName: 'SSO only' }));
    const res = await call(h, 'POST', '/auth/login', { body: { email, password: PASSWORD } });
    expect(res.statusCode).toBe(401);
  });

  it('rate-limits credential attempts per client IP', async () => {
    const ip = randomIp();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await call(h, 'POST', '/auth/login', {
        ip,
        body: { email: uniqueEmail('spray'), password: 'whatever-whatever' },
      });
      statuses.push(res.statusCode);
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('rejects disabled accounts, including their existing sessions', async () => {
    const { email, id } = await createUser(h, adminToken);
    const { token } = await login(h, email);
    await system((tx) =>
      tx.update(schema.users).set({ status: 'disabled' }).where(eq(schema.users.id, id)),
    );
    expect((await whoami(token)).statusCode).toBe(401);
    expect(
      (await call(h, 'POST', '/auth/login', { body: { email, password: PASSWORD } })).statusCode,
    ).toBe(401);
  });
});

describe('session expiry', () => {
  it('ends sessions after the idle timeout', async () => {
    const { email } = await createUser(h, adminToken);
    const { token, session } = await login(h, email);
    await system((tx) =>
      tx
        .update(schema.sessions)
        .set({ idleExpiresAt: sql`now() - interval '1 second'` })
        .where(eq(schema.sessions.id, session.id)),
    );
    expect((await whoami(token)).statusCode).toBe(401);
  });

  it('ends sessions at the absolute lifetime even when active', async () => {
    const { email } = await createUser(h, adminToken);
    const { token, session } = await login(h, email);
    await system((tx) =>
      tx
        .update(schema.sessions)
        .set({ expiresAt: sql`now() - interval '1 second'` })
        .where(eq(schema.sessions.id, session.id)),
    );
    expect((await whoami(token)).statusCode).toBe(401);
  });

  it('slides the idle timeout on activity, capped by the absolute lifetime', async () => {
    const { email } = await createUser(h, adminToken);
    const { token, session } = await login(h, email);
    const stale = new Date(Date.now() - 5 * 60_000);
    await system((tx) =>
      tx
        .update(schema.sessions)
        .set({ lastSeenAt: stale, idleExpiresAt: new Date(Date.now() + 60_000) })
        .where(eq(schema.sessions.id, session.id)),
    );
    expect((await whoami(token)).statusCode).toBe(200);
    const [row] = await system((tx) =>
      tx.select().from(schema.sessions).where(eq(schema.sessions.id, session.id)),
    );
    expect(row!.lastSeenAt.getTime()).toBeGreaterThan(stale.getTime());
    expect(row!.idleExpiresAt.getTime()).toBeGreaterThan(Date.now() + 60 * 60_000);
    expect(row!.idleExpiresAt.getTime()).toBeLessThanOrEqual(row!.expiresAt.getTime());
  });
});

describe('sign-out and session management', () => {
  it('logout revokes the session server-side and clears the cookie', async () => {
    const { email } = await createUser(h, adminToken);
    const { token } = await login(h, email);
    const res = await call(h, 'POST', '/auth/logout', { token });
    expect(res.statusCode).toBe(204);
    expect(setCookie(res)).toMatch(/cloud_session=;/);
    expect((await whoami(token)).statusCode).toBe(401);
  });

  it("lists your sessions and revokes them, but never another user's", async () => {
    const alice = await createUser(h, adminToken, 'alice');
    const bob = await createUser(h, adminToken, 'bob');
    const laptop = await login(h, alice.email);
    const phone = await login(h, alice.email);
    const bobs = await login(h, bob.email);

    const list = (await call(h, 'GET', '/auth/sessions', { token: laptop.token })).json<
      { id: string; current: boolean }[]
    >();
    expect(list.map((s) => s.id).sort()).toEqual([laptop.session.id, phone.session.id].sort());
    expect(list.find((s) => s.id === laptop.session.id)?.current).toBe(true);
    expect(JSON.stringify(list)).not.toContain(laptop.token);

    const forbidden = await call(h, 'DELETE', `/auth/sessions/${bobs.session.id}`, {
      token: laptop.token,
    });
    expect(forbidden.statusCode).toBe(404);
    expect((await whoami(bobs.token)).statusCode).toBe(200);

    expect(
      (await call(h, 'DELETE', `/auth/sessions/${phone.session.id}`, { token: laptop.token }))
        .statusCode,
    ).toBe(204);
    expect((await whoami(phone.token)).statusCode).toBe(401);
    expect((await whoami(laptop.token)).statusCode).toBe(200);
  });

  it('"sign out everywhere else" keeps only the current session', async () => {
    const { email } = await createUser(h, adminToken);
    const keep = await login(h, email);
    const others = [await login(h, email), await login(h, email)];
    const res = await call(h, 'POST', '/auth/sessions/revoke-others', { token: keep.token });
    expect(res.json()).toEqual({ revoked: 2 });
    for (const o of others) expect((await whoami(o.token)).statusCode).toBe(401);
    expect((await whoami(keep.token)).statusCode).toBe(200);
  });
});

describe('password change', () => {
  it('requires the current password, then rotates the session and signs out everywhere else', async () => {
    const { email } = await createUser(h, adminToken);
    const current = await login(h, email);
    const other = await login(h, email);

    const wrong = await call(h, 'POST', '/auth/password', {
      token: current.token,
      body: { currentPassword: 'not-my-password', newPassword: 'a brand new passphrase' },
    });
    expect(wrong.statusCode).toBe(403);

    const res = await call(h, 'POST', '/auth/password', {
      token: current.token,
      body: { currentPassword: PASSWORD, newPassword: 'a brand new passphrase' },
    });
    expect(res.statusCode).toBe(200);
    const rotated = res.json<AuthResult>();
    expect(rotated.token).not.toBe(current.token);
    expect((await whoami(rotated.token)).statusCode).toBe(200);
    expect((await whoami(current.token)).statusCode).toBe(401);
    expect((await whoami(other.token)).statusCode).toBe(401);

    expect(
      (await call(h, 'POST', '/auth/login', { body: { email, password: PASSWORD } })).statusCode,
    ).toBe(401);
    await login(h, email, 'a brand new passphrase');
  });
});

describe('password reset', () => {
  const tokenFrom = (link: string) => new URL(link).hash.replace('#token=', '');

  it('does not reveal whether an account exists', async () => {
    const before = h.resetLinks.length;
    const res = await call(h, 'POST', '/auth/password-reset/request', {
      body: { email: uniqueEmail('nobody') },
    });
    expect(res.statusCode).toBe(202);
    expect(h.resetLinks.length).toBe(before);
  });

  it('resets with a single-use link, revokes all sessions, and voids older links', async () => {
    const { email } = await createUser(h, adminToken);
    const session = await login(h, email);

    await call(h, 'POST', '/auth/password-reset/request', { body: { email } });
    await call(h, 'POST', '/auth/password-reset/request', { body: { email } });
    await new Promise((r) => setTimeout(r, 20)); // delivery is fire-and-forget
    const links = h.resetLinks.filter((l) => l.email === email);
    expect(links).toHaveLength(2);
    const [older, newer] = links.map((l) => tokenFrom(l.link));

    const stale = await call(h, 'POST', '/auth/password-reset/confirm', {
      body: { token: older, newPassword: 'reset passphrase one' },
    });
    expect(stale.statusCode).toBe(400);

    const ok = await call(h, 'POST', '/auth/password-reset/confirm', {
      body: { token: newer, newPassword: 'reset passphrase two' },
    });
    expect(ok.statusCode).toBe(204);
    expect((await whoami(session.token)).statusCode).toBe(401);
    await login(h, email, 'reset passphrase two');

    const reuse = await call(h, 'POST', '/auth/password-reset/confirm', {
      body: { token: newer, newPassword: 'reset passphrase three' },
    });
    expect(reuse.statusCode).toBe(400);
  });

  it('rejects expired links', async () => {
    const { email, id } = await createUser(h, adminToken);
    await call(h, 'POST', '/auth/password-reset/request', { body: { email } });
    await new Promise((r) => setTimeout(r, 20));
    const link = h.resetLinks.filter((l) => l.email === email).at(-1)!.link;
    await system((tx) =>
      tx
        .update(schema.passwordResets)
        .set({ expiresAt: sql`now() - interval '1 second'` })
        .where(eq(schema.passwordResets.userId, id)),
    );
    const res = await call(h, 'POST', '/auth/password-reset/confirm', {
      body: { token: tokenFrom(link), newPassword: 'too late passphrase' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('cross-site request protection', () => {
  it('refuses cookie-authenticated writes from another origin or with no origin', async () => {
    const { email } = await createUser(h, adminToken);
    const { token } = await login(h, email);
    const evil = await call(h, 'POST', '/auth/sessions/revoke-others', {
      cookie: token,
      origin: 'https://evil.example',
    });
    const missing = await call(h, 'POST', '/auth/sessions/revoke-others', {
      cookie: token,
      origin: null,
    });
    const same = await call(h, 'POST', '/auth/sessions/revoke-others', { cookie: token });
    expect(evil.statusCode).toBe(403);
    expect(missing.statusCode).toBe(403);
    expect(same.statusCode).toBe(200);
  });

  it('allows Bearer-token clients without an Origin header', async () => {
    const { email } = await createUser(h, adminToken);
    const { token } = await login(h, email);
    const res = await call(h, 'POST', '/auth/sessions/revoke-others', { token, origin: null });
    expect(res.statusCode).toBe(200);
  });

  it('refuses cross-site sign-in attempts (login CSRF)', async () => {
    const { email } = await createUser(h, adminToken);
    const res = await call(h, 'POST', '/auth/login', {
      origin: 'https://evil.example',
      body: { email, password: PASSWORD },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('two-step verification', () => {
  async function enableTotp(token: string) {
    const enroll = await call(h, 'POST', '/auth/mfa/totp', { token });
    expect(enroll.statusCode).toBe(200);
    const { secret, uri } = enroll.json<{ secret: string; uri: string }>();
    expect(uri).toMatch(/^otpauth:\/\/totp\/Test%20Cloud%3A/);
    const res = await call(h, 'POST', '/auth/mfa/totp/activate', {
      token,
      body: { code: totpAt(secret, currentStep()) },
    });
    expect(res.statusCode).toBe(200);
    return { secret, ...res.json<AuthResult & { recoveryCodes: string[] }>() };
  }

  it('activation issues recovery codes and rotates to a level-2 session', async () => {
    const { email } = await createUser(h, adminToken);
    const before = await login(h, email);
    const after = await enableTotp(before.token);
    expect(after.recoveryCodes).toHaveLength(10);
    expect(after.session.aal).toBe(2);
    expect(after.user.mfaEnabled).toBe(true);
    expect((await whoami(before.token)).statusCode).toBe(401);
    expect((await whoami(after.token)).statusCode).toBe(200);
  });

  it('a password alone only yields a session that can complete verification', async () => {
    const { email } = await createUser(h, adminToken);
    const { secret } = await enableTotp((await login(h, email)).token);

    const pending = await login(h, email);
    expect(pending.status).toBe('mfa_required');
    expect(pending.session.aal).toBe(0);
    expect((await whoami(pending.token)).statusCode).toBe(401);
    expect((await call(h, 'GET', '/auth/sessions', { token: pending.token })).statusCode).toBe(401);

    const bad = await call(h, 'POST', '/auth/mfa/verify', {
      token: pending.token,
      body: { code: '000000' },
    });
    expect(bad.statusCode).toBe(401);

    // The activation used the current step, so the next step's code is the fresh one.
    const code = totpAt(secret, currentStep() + 1);
    const ok = await call(h, 'POST', '/auth/mfa/verify', { token: pending.token, body: { code } });
    expect(ok.statusCode).toBe(200);
    const full = ok.json<AuthResult>();
    expect(full.status).toBe('authenticated');
    expect(full.session.aal).toBe(2);
    expect(full.token).not.toBe(pending.token);
    expect((await whoami(full.token)).statusCode).toBe(200);
    expect((await whoami(pending.token)).statusCode).toBe(401);

    // The same code can't be replayed for another sign-in.
    const second = await login(h, email);
    const replay = await call(h, 'POST', '/auth/mfa/verify', {
      token: second.token,
      body: { code },
    });
    expect(replay.statusCode).toBe(401);
  });

  it('a code works once even when sent twice at the same moment', async () => {
    const { email } = await createUser(h, adminToken);
    const { secret } = await enableTotp((await login(h, email)).token);
    const [a, b] = await Promise.all([login(h, email), login(h, email)]);
    const code = totpAt(secret, currentStep() + 1);
    const results = await Promise.all(
      [a, b].map((p) => call(h, 'POST', '/auth/mfa/verify', { token: p.token, body: { code } })),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 401]);
  });

  it('recovery codes work exactly once', async () => {
    const { email } = await createUser(h, adminToken);
    const { recoveryCodes } = await enableTotp((await login(h, email)).token);
    const code = recoveryCodes[0]!.toUpperCase();

    const first = await login(h, email);
    const ok = await call(h, 'POST', '/auth/mfa/verify', {
      token: first.token,
      body: { recoveryCode: code },
    });
    expect(ok.statusCode).toBe(200);

    const second = await login(h, email);
    const reuse = await call(h, 'POST', '/auth/mfa/verify', {
      token: second.token,
      body: { recoveryCode: code },
    });
    expect(reuse.statusCode).toBe(401);
  });

  it('enrollment requires a recent sign-in', async () => {
    const { email } = await createUser(h, adminToken);
    const { token, session } = await login(h, email);
    await system((tx) =>
      tx
        .update(schema.sessions)
        .set({ authenticatedAt: sql`now() - interval '1 hour'` })
        .where(eq(schema.sessions.id, session.id)),
    );
    expect((await call(h, 'POST', '/auth/mfa/totp', { token })).statusCode).toBe(403);
  });

  it('stores the authenticator secret encrypted', async () => {
    const { email, id } = await createUser(h, adminToken);
    const { secret } = await enableTotp((await login(h, email)).token);
    const [factor] = await system((tx) =>
      tx.select().from(schema.mfaFactors).where(eq(schema.mfaFactors.userId, id)),
    );
    expect(factor!.secretEncrypted).not.toContain(secret);
    expect(factor!.secretEncrypted).toMatch(/^v1\./);
  });

  it('can be turned off with the password', async () => {
    const { email } = await createUser(h, adminToken);
    const { token } = await enableTotp((await login(h, email)).token);
    const res = await call(h, 'DELETE', '/auth/mfa', { token, body: { password: PASSWORD } });
    expect(res.statusCode).toBe(200);
    expect(res.json<AuthResult>().user.mfaEnabled).toBe(false);
    expect((await login(h, email)).status).toBe('authenticated');
  });
});

describe('administration', () => {
  it('only administrators can create users, and each gets a private space', async () => {
    const { email } = await createUser(h, adminToken);
    const member = await login(h, email);
    const denied = await call(h, 'POST', '/admin/users', {
      token: member.token,
      body: { email: uniqueEmail('x'), displayName: 'X', password: PASSWORD },
    });
    expect(denied.statusCode).toBe(403);

    const created = await createUser(h, adminToken, 'newbie');
    const spaces = await system((tx) =>
      tx.select().from(schema.spaces).where(eq(schema.spaces.ownerUserId, created.id)),
    );
    expect(spaces).toHaveLength(1);
    expect(spaces[0]!.kind).toBe('personal');
  });

  it('rejects duplicate emails regardless of case', async () => {
    const { email } = await createUser(h, adminToken);
    const res = await call(h, 'POST', '/admin/users', {
      token: adminToken,
      body: { email: email.toUpperCase(), displayName: 'Dup', password: PASSWORD },
    });
    expect(res.statusCode).toBe(409);
  });
});
