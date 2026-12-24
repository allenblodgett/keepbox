import { authenticate } from '@keepbox/directory';
import { schema, withSystem } from '@keepbox/db';
import { eq } from 'drizzle-orm';
import { Attribute, Change, Client } from 'ldapts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  login,
  PASSWORD,
  randomIp,
  type Harness,
} from '../../../test/harness.ts';

/**
 * LDAP sign-in and sync (CLOUD-16) against the development OpenLDAP
 * (dev/openldap). Skipped when it isn't running.
 */
const URL_ = process.env.LDAP_TEST_URL ?? 'ldap://localhost:1389';
const BASE = 'dc=cloud,dc=test';
const ADMIN_DN = `cn=admin,${BASE}`;
const ADMIN_PW = 'admin-test-password'; // dev/openldap fixture, test data only
const USER_PW = 'ldap-test-password';

const ldap = async <T>(fn: (c: Client) => Promise<T>): Promise<T> => {
  const c = new Client({ url: URL_, timeout: 5000, connectTimeout: 5000 });
  try {
    await c.bind(ADMIN_DN, ADMIN_PW);
    return await fn(c);
  } finally {
    await c.unbind().catch(() => {});
  }
};
const reachable = await ldap(() => Promise.resolve(true)).catch(() => false);

let h: Harness;
let adminToken: string;
let directoryId: string;
const tag = Math.random().toString(36).slice(2, 7);
const created: string[] = [];

const directory = (changes: Record<string, unknown> = {}) => ({
  name: 'Company directory',
  url: URL_,
  bindDn: `uid=reader,ou=people,${BASE}`,
  bindPassword: 'reader-test-password',
  userBaseDn: `ou=people,${BASE}`,
  userFilter: '(&(objectClass=inetOrgPerson)(mail=*)(!(description=inactive)))',
  groupBaseDn: `ou=groups,${BASE}`,
  groupSync: 'create',
  adminGroup: 'cloud-admins',
  ...changes,
});

const signIn = (email: string, password = USER_PW) =>
  call(h, 'POST', '/auth/login', { body: { email, password }, ip: randomIp() });

async function addPerson(uid: string, cn: string) {
  const dn = `uid=${uid},ou=people,${BASE}`;
  await ldap((c) =>
    c.add(dn, {
      objectClass: ['inetOrgPerson'],
      uid,
      cn,
      sn: cn.split(' ').pop()!,
      mail: `${uid}@ldap.test`,
      userPassword: USER_PW,
    }),
  );
  created.push(dn);
  return dn;
}
const setAttr = (
  dn: string,
  type: string,
  values: string[],
  operation: 'replace' | 'delete' = 'replace',
) =>
  ldap((c) =>
    c.modify(dn, new Change({ operation, modification: new Attribute({ type, values }) })),
  );

const groupNames = async (userId: string) =>
  (
    await withSystem(h.db.db, (tx) =>
      tx
        .select({ name: schema.groups.name })
        .from(schema.groupMembers)
        .innerJoin(schema.groups, eq(schema.groups.id, schema.groupMembers.groupId))
        .where(eq(schema.groupMembers.userId, userId)),
    )
  )
    // Names match case-insensitively (another test file may have made "Engineering").
    .map((g) => g.name.toLowerCase())
    .sort();

describe.skipIf(!reachable)('LDAP directory', () => {
  beforeAll(async () => {
    h = await createHarness();
    adminToken = (await createAdmin(h)).token;
    const res = await call(h, 'POST', '/admin/directories', {
      token: adminToken,
      body: directory(),
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.body).not.toContain('reader-test-password');
    directoryId = res.json<{ id: string }>().id;
  });
  afterAll(async () => {
    for (const dn of created) await ldap((c) => c.del(dn)).catch(() => {});
    await h?.close();
  });

  it('checks the connection and counts what the settings find', async () => {
    const res = await call(h, 'POST', `/admin/directories/${directoryId}/test`, {
      token: adminToken,
    });
    expect(res.statusCode, res.body).toBe(200);
    const found = res.json<{ people: number; groups: number }>();
    expect(found.people).toBeGreaterThanOrEqual(2);
    expect(found.groups).toBe(3);
  });

  it('signs in with directory passwords, creating accounts with nested groups and admin rights', async () => {
    const dana = await signIn('dana');
    expect(dana.statusCode, dana.body).toBe(200);
    const d = dana.json<{ user: { id: string; displayName: string; isAdmin: boolean } }>().user;
    expect(d).toMatchObject({ displayName: 'Dana Directory', isAdmin: true });
    expect(await groupNames(d.id)).toEqual(['cloud-admins', 'engineering']);

    // Eli is in "backend", which is inside "engineering"; signing in with an email works too.
    const eli = await signIn('eli@ldap.test');
    expect(eli.statusCode).toBe(200);
    const e = eli.json<{ user: { id: string; isAdmin: boolean } }>().user;
    expect(e.isAdmin).toBe(false);
    expect(await groupNames(e.id)).toEqual(['backend', 'engineering']);

    // The same person next time.
    expect((await signIn('dana')).json<{ user: { id: string } }>().user.id).toBe(d.id);
  });

  it('refuses wrong and empty passwords, and filter tricks', async () => {
    expect((await signIn('dana', 'wrong')).statusCode).toBe(401);
    expect((await signIn('*')).statusCode).toBe(401);
    // Unescaped, "dan*" would match exactly Dana and sign in with her password.
    expect((await signIn('dan*')).statusCode).toBe(401);
    expect((await signIn('dana)(uid=*')).statusCode).toBe(401);
    // Empty passwords never reach the directory (they'd be an anonymous bind).
    const dir = await withSystem(h.db.db, (tx) =>
      tx.select().from(schema.directories).where(eq(schema.directories.id, directoryId)),
    );
    const { directoryConfig } = await import('@keepbox/directory');
    const config = directoryConfig(dir[0]!, 'test-secret-'.padEnd(40, 'x'));
    expect(await authenticate(config, 'dana', '', { allowPlain: true })).toBeNull();
  });

  it('asks people with an existing account to connect it, then signs them in to it', async () => {
    const uid = `fay-${tag}`;
    await addPerson(uid, 'Fay Directory');
    const local = await call(h, 'POST', '/admin/users', {
      token: adminToken,
      body: { email: `${uid}@ldap.test`, displayName: 'Fay Local', password: PASSWORD },
    });
    const fayId = local.json<{ id: string }>().id;
    const refused = await signIn(uid);
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ title: string }>().title).toMatch(/already exists/);

    const session = await login(h, `${uid}@ldap.test`);
    const wrong = await call(h, 'POST', `/auth/directories/${directoryId}/link`, {
      token: session.token,
      body: { username: uid, password: 'nope' },
    });
    expect(wrong.statusCode).toBe(401);
    const linked = await call(h, 'POST', `/auth/directories/${directoryId}/link`, {
      token: session.token,
      body: { username: uid, password: USER_PW },
    });
    expect(linked.statusCode).toBe(204);
    const now = await signIn(uid);
    expect(now.json<{ user: { id: string } }>().user.id).toBe(fayId);
    const mine = (await call(h, 'GET', '/auth/directories', { token: session.token })).json<{
      accounts: { directoryName: string; username: string }[];
    }>();
    expect(mine.accounts).toMatchObject([{ directoryName: 'Company directory', username: uid }]);
  });

  it('syncs names, disables people who leave and brings them back', async () => {
    const uid = `gus-${tag}`;
    const dn = await addPerson(uid, 'Gus Directory');
    const first = await signIn(uid);
    const gus = first.json<{ user: { id: string } }>().user;
    const token = first.json<{ token: string }>().token;

    await setAttr(dn, 'cn', ['Gus Renamed']);
    const sync = await call(h, 'POST', `/admin/directories/${directoryId}/sync`, {
      token: adminToken,
    });
    expect(sync.statusCode, sync.body).toBe(200);
    expect(sync.json<{ updated: number }>().updated).toBeGreaterThanOrEqual(1);
    const [renamed] = await withSystem(h.db.db, (tx) =>
      tx.select().from(schema.users).where(eq(schema.users.id, gus.id)),
    );
    expect(renamed!.displayName).toBe('Gus Renamed');

    // Leaving (here: marked inactive, so the filter no longer finds him) disables the account.
    await setAttr(dn, 'description', ['inactive']);
    expect(
      (
        await call(h, 'POST', `/admin/directories/${directoryId}/sync`, { token: adminToken })
      ).json(),
    ).toMatchObject({
      disabled: 1,
    });
    expect((await call(h, 'GET', '/auth/session', { token })).statusCode).toBe(401);
    expect((await signIn(uid)).statusCode).toBe(401);

    // Back in the directory: back in Keepbox.
    await setAttr(dn, 'description', ['inactive'], 'delete');
    expect(
      (
        await call(h, 'POST', `/admin/directories/${directoryId}/sync`, { token: adminToken })
      ).json(),
    ).toMatchObject({
      reenabled: 1,
    });
    expect((await signIn(uid)).statusCode).toBe(200);
  });

  it('refuses to disable most people at once when the directory looks wrong', async () => {
    const put = await call(h, 'PUT', `/admin/directories/${directoryId}`, {
      token: adminToken,
      body: directory({ userBaseDn: `ou=groups,${BASE}`, bindPassword: undefined }),
    });
    expect(put.statusCode, put.body).toBe(200);
    const sync = await call(h, 'POST', `/admin/directories/${directoryId}/sync`, {
      token: adminToken,
    });
    expect(sync.statusCode).toBe(409);
    expect(sync.json<{ title: string }>().title).toMatch(/Nothing was disabled/);
    // None of this directory's people were disabled.
    const disabled = await withSystem(h.db.db, (tx) =>
      tx
        .select({ id: schema.users.id })
        .from(schema.users)
        .innerJoin(schema.directoryAccounts, eq(schema.directoryAccounts.userId, schema.users.id))
        .where(eq(schema.users.status, 'disabled')),
    );
    expect(disabled).toHaveLength(0);
    const listed = (await call(h, 'GET', '/admin/directories', { token: adminToken })).json<
      { lastSyncError: string | null }[]
    >();
    expect(listed[0]!.lastSyncError).toMatch(/Nothing was disabled/);
    await call(h, 'PUT', `/admin/directories/${directoryId}`, {
      token: adminToken,
      body: directory({ bindPassword: undefined }),
    });
  });

  it('rejects unsafe settings', async () => {
    const bad = await call(h, 'POST', '/admin/directories', {
      token: adminToken,
      body: directory({ userFilter: 'objectClass=*)(uid=*' }),
    });
    expect(bad.statusCode).toBe(400);
    const noPassword = await call(h, 'POST', '/admin/directories', {
      token: adminToken,
      body: directory({ bindPassword: undefined }),
    });
    expect(noPassword.statusCode).toBe(400);
  });
});
