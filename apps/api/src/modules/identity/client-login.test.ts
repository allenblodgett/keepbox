import { schema, withSystem } from '@keepbox/db';
import { createTestDatabase, type TestDatabase } from '@keepbox/db/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  type Harness,
} from '../../../test/harness.ts';

/**
 * Apps signing in through the browser (CLOUD-39), and two independent
 * installations used side by side without anything crossing between them.
 */
let a: Harness;
let b: Harness;
let otherDb: TestDatabase;

interface Started {
  loginUrl: string;
  code: string;
  pollToken: string;
}
const start = (h: Harness, clientName = 'Keepbox Desktop on test-laptop') =>
  call(h, 'POST', '/auth/client-login', { body: { clientName } }).then((r) => {
    expect(r.statusCode, r.body).toBe(201);
    return r.json<Started>();
  });
const flowId = (s: Started) => new URL(s.loginUrl).searchParams.get('flow')!;
const poll = (h: Harness, pollToken: string) =>
  call(h, 'POST', '/auth/client-login/poll', { body: { pollToken } });

/** A person with a browser session on one installation. */
async function person(h: Harness, name: string) {
  const adminToken = (await createAdmin(h)).token;
  const { email } = await createUser(h, adminToken, name);
  return login(h, email);
}

beforeAll(async () => {
  a = await createHarness();
  otherDb = await createTestDatabase();
  b = await createHarness({ databaseUrl: otherDb.url });
});
afterAll(async () => {
  await a?.close();
  await b?.close();
  await otherDb?.drop();
});

describe('signing an app in through the browser', () => {
  it('hands the approved app its own token, once', async () => {
    const browser = await person(a, 'Alice');
    const flow = await start(a);
    expect(flow.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(flow.loginUrl).toMatch(/^http:\/\/cloud\.test\/login\/client\?flow=/);

    // Waiting for the person.
    expect((await poll(a, flow.pollToken)).statusCode).toBe(202);
    // The approval page needs a signed-in person, and shows the same code.
    expect((await call(a, 'GET', `/auth/client-login/${flowId(flow)}`)).statusCode).toBe(401);
    const shown = await call(a, 'GET', `/auth/client-login/${flowId(flow)}`, {
      token: browser.token,
    });
    expect(shown.json()).toMatchObject({
      clientName: 'Keepbox Desktop on test-laptop',
      code: flow.code,
    });

    expect(
      (
        await call(a, 'POST', `/auth/client-login/${flowId(flow)}/approve`, {
          token: browser.token,
        })
      ).statusCode,
    ).toBe(204);
    const got = await poll(a, flow.pollToken);
    expect(got.statusCode).toBe(200);
    const { token, instanceId } = got.json<{ token: string; instanceId: string }>();
    expect(token).not.toBe(browser.token);

    // It works, as an app session the person can see and revoke.
    const sessions = (await call(a, 'GET', '/auth/sessions', { token: browser.token })).json<
      { id: string; kind: string; clientName: string | null; expiresAt: string }[]
    >();
    const appSession = sessions.find((s) => s.kind === 'app')!;
    expect(appSession.clientName).toBe('Keepbox Desktop on test-laptop');
    expect(new Date(appSession.expiresAt).getTime() - Date.now()).toBeGreaterThan(170 * 86_400_000);
    expect((await call(a, 'GET', '/auth/session', { token })).statusCode).toBe(200);

    // Only once.
    expect((await poll(a, flow.pollToken)).statusCode).toBe(410);
    // And the discovery document names the same installation.
    const discovery = await a.app.inject({
      method: 'GET',
      url: '/.well-known/cloud-configuration',
    });
    expect(discovery.json<{ instanceId: string; clientLoginUrl: string }>()).toMatchObject({
      instanceId,
      clientLoginUrl: 'http://cloud.test/api/v1/auth/client-login',
    });

    // Signing the app out (from the browser) ends it.
    expect(
      (await call(a, 'DELETE', `/auth/sessions/${appSession.id}`, { token: browser.token }))
        .statusCode,
    ).toBe(204);
    expect((await call(a, 'GET', '/auth/session', { token })).statusCode).toBe(401);
  });

  it('tells the app when the person refuses, or the link expires', async () => {
    const browser = await person(a, 'Bob');
    const denied = await start(a);
    await call(a, 'POST', `/auth/client-login/${flowId(denied)}/deny`, { token: browser.token });
    expect((await poll(a, denied.pollToken)).json()).toEqual({ status: 'denied' });
    // An answered request can't be approved after all.
    expect(
      (
        await call(a, 'POST', `/auth/client-login/${flowId(denied)}/approve`, {
          token: browser.token,
        })
      ).statusCode,
    ).toBe(409);

    const old = await start(a);
    await withSystem(a.db.db, (tx) =>
      tx
        .update(schema.clientLogins)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(schema.clientLogins.id, flowId(old))),
    );
    expect((await poll(a, old.pollToken)).statusCode).toBe(410);
    expect(
      (await call(a, 'GET', `/auth/client-login/${flowId(old)}`, { token: browser.token }))
        .statusCode,
    ).toBe(404);
    expect((await poll(a, 'x'.repeat(43))).statusCode).toBe(410); // a made-up poll token
  });
});

describe('approving an app safely', () => {
  it('keeps app sessions out of administration, without a fresh sign-in', async () => {
    const adminBrowser = await createAdmin(a);
    expect((await call(a, 'GET', '/admin/users', { token: adminBrowser.token })).statusCode).toBe(
      200,
    );
    const flow = await start(a, 'Keepbox Files (iPhone)');
    await call(a, 'POST', `/auth/client-login/${flowId(flow)}/approve`, {
      token: adminBrowser.token,
    });
    const { token } = (await poll(a, flow.pollToken)).json<{ token: string }>();
    // Files work; administration doesn't.
    expect((await call(a, 'GET', '/spaces', { token })).statusCode).toBe(200);
    expect((await call(a, 'GET', '/admin/users', { token })).statusCode).toBe(403);

    // Nor does the approval count as a recent sign-in (no adding a second factor).
    await withSystem(a.db.db, (tx) =>
      tx
        .update(schema.sessions)
        .set({ authenticatedAt: new Date(Date.now() - 60 * 60_000) })
        .where(eq(schema.sessions.id, adminBrowser.session.id)),
    );
    const late = await start(a, 'Keepbox Files (iPhone)');
    await call(a, 'POST', `/auth/client-login/${flowId(late)}/approve`, {
      token: adminBrowser.token,
    });
    const lateToken = (await poll(a, late.pollToken)).json<{ token: string }>().token;
    expect((await call(a, 'POST', '/auth/mfa/totp', { token: lateToken })).statusCode).toBe(403);
  });

  it('only approves from a browser, and tells the person by email', async () => {
    const browser = await person(a, 'Dana');
    const first = await start(a, 'Keepbox Desktop');
    await call(a, 'POST', `/auth/client-login/${flowId(first)}/approve`, {
      token: browser.token,
    });
    const appToken = (await poll(a, first.pollToken)).json<{ token: string }>().token;
    expect(a.appApprovals).toContainEqual({
      email: browser.user.email,
      clientName: 'Keepbox Desktop',
    });

    // An app can't approve another app.
    const second = await start(a, 'Keepbox Files (iPhone)');
    const byApp = await call(a, 'POST', `/auth/client-login/${flowId(second)}/approve`, {
      token: appToken,
    });
    expect(byApp.statusCode).toBe(403);
    expect((await poll(a, second.pollToken)).statusCode).toBe(202);
  });
});

describe('two installations side by side', () => {
  it('keeps accounts, tokens and content apart', async () => {
    const onA = await person(a, 'Carol');
    const onB = await person(b, 'Carol');
    // Each installation generates its own identity on first use (the test harness
    // reports a fixed one over HTTP, so compare the stored ones).
    for (const h of [a, b])
      await h.app.inject({ method: 'GET', url: '/.well-known/cloud-configuration' });
    const realIds = await Promise.all(
      [a, b].map((h) =>
        withSystem(h.db.db, (tx) =>
          tx.select({ id: schema.instance.instanceId }).from(schema.instance),
        ),
      ),
    );
    expect(realIds[0]![0]!.id).not.toBe(realIds[1]![0]!.id);

    // An app signed in to each.
    const tokens: string[] = [];
    for (const [h, browser] of [
      [a, onA],
      [b, onB],
    ] as const) {
      const flow = await start(h, 'Keepbox Desktop');
      await call(h, 'POST', `/auth/client-login/${flowId(flow)}/approve`, { token: browser.token });
      tokens.push((await poll(h, flow.pollToken)).json<{ token: string }>().token);
    }
    const [tokenA, tokenB] = tokens as [string, string];

    // Content on A.
    const spaces = (await call(a, 'GET', '/spaces', { token: tokenA })).json<
      { id: string; kind: string }[]
    >();
    const folder = await call(a, 'POST', '/files/folders', {
      token: tokenA,
      body: { spaceId: spaces.find((s) => s.kind === 'personal')!.id, name: 'Only on A' },
    });
    expect(folder.statusCode).toBe(201);

    // Each token works only where it was issued; same names, same emails or not.
    expect((await call(a, 'GET', '/auth/session', { token: tokenB })).statusCode).toBe(401);
    expect((await call(b, 'GET', '/auth/session', { token: tokenA })).statusCode).toBe(401);
    expect((await call(b, 'GET', '/auth/session', { token: onA.token })).statusCode).toBe(401);
    // B knows nothing about A's folder.
    expect(
      (await call(b, 'GET', `/files/${folder.json<{ id: string }>().id}`, { token: tokenB }))
        .statusCode,
    ).toBe(404);
    // A poll token from A means nothing on B.
    const flowOnA = await start(a);
    expect((await poll(b, flowOnA.pollToken)).statusCode).toBe(410);
  });

  it('sends the browser back to the app’s own URL scheme, and nowhere else', async () => {
    const startWith = (returnUrl: string) =>
      call(a, 'POST', '/auth/client-login', {
        body: { clientName: 'Keepbox Files on iPhone', returnUrl },
      });
    for (const bad of [
      'https://evil.example/x',
      'javascript:alert(1)',
      'http://localhost/',
      'myapp:/x',
      'data:text/html,x',
    ])
      expect((await startWith(bad)).statusCode, bad).toBe(400);
    const ok = await startWith('com.allenjblodgett.keepbox.files:/signed-in');
    expect(ok.statusCode, ok.body).toBe(201);
    const id = new URL(ok.json<{ loginUrl: string }>().loginUrl).searchParams.get('flow');
    const { token } = await person(a, 'Returner');
    const described = await call(a, 'GET', `/auth/client-login/${id}`, { token });
    expect(described.json<{ returnUrl: string }>().returnUrl).toBe(
      'com.allenjblodgett.keepbox.files:/signed-in',
    );
  });
});
