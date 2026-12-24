import { schema, withPrincipal, withSystem } from '@keepbox/db';
import { createLogger } from '@keepbox/logger';
import { Mailer, type MailMessage } from '@keepbox/mail';
import { deliverNotificationEmails, notificationHandlers } from '@keepbox/notifications';
import type { EventEnvelope } from '@keepbox/queue';
import { asc, eq } from 'drizzle-orm';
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
let adminId: string;

interface Person {
  id: string;
  token: string;
  space: string;
  sessionId: string;
  email: string;
}
async function person(name: string): Promise<Person> {
  const { email, id } = await createUser(h, adminToken, name);
  const auth = await login(h, email);
  const spaces = (await call(h, 'GET', '/spaces', { token: auth.token })).json<
    { id: string; kind: string }[]
  >();
  return {
    id,
    email,
    token: auth.token,
    sessionId: auth.session.id,
    space: spaces.find((s) => s.kind === 'personal')!.id,
  };
}

const folder = async (p: Person, name: string, parentId?: string) => {
  const res = await call(h, 'POST', '/files/folders', {
    token: p.token,
    body: { spaceId: p.space, name, ...(parentId && { parentId }) },
  });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json<{ id: string }>().id;
};
const share = async (p: Person, nodeId: string, to: string, role = 'commenter', type = 'user') => {
  const res = await call(h, 'POST', `/access/files.node/${nodeId}`, {
    token: p.token,
    body: { principalType: type, principalId: to, role },
  });
  if (res.statusCode !== 200) throw new Error(res.body);
  return res.json<{ grantId: string }>().grantId;
};
const comment = async (p: Person, id: string, body: string) => {
  const res = await call(h, 'POST', `/comments/files.node/${id}`, {
    token: p.token,
    body: { body },
  });
  if (res.statusCode !== 201) throw new Error(res.body);
};

interface Item {
  id: string;
  type: string;
  text: string;
  excerpt: string | null;
  link: string;
  count: number;
  read: boolean;
}
const inbox = async (p: Person) =>
  (await call(h, 'GET', '/notifications', { token: p.token })).json<{
    items: Item[];
    unread: number;
  }>();

/** Runs the worker's notification handlers over every new outbox event, like the queue would. */
const handlers = notificationHandlers({ defaultQuotaBytes: 0 });
const seen = new Set<string>();
async function drain() {
  const rows = await withSystem(h.db.db, (tx) =>
    tx.select().from(schema.outbox).orderBy(asc(schema.outbox.occurredAt)),
  );
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    for (const handler of handlers.filter((x) => x.event === row.type)) {
      const event = {
        eventId: row.id,
        type: row.type,
        payload: row.payload,
        actorId: row.actorId,
        occurredAt: row.occurredAt.toISOString(),
      } as EventEnvelope;
      // Each handler takes its own event type; the row's type picked this one.
      const handle = handler.handle as (ctx: object) => Promise<void>;
      await withSystem(h.db.db, (tx) =>
        handle({ tx, event, prepared: undefined, attempt: 1, log: h.app.log }),
      );
    }
  }
}

let alice: Person;
let bob: Person;
let carol: Person;

beforeAll(async () => {
  h = await createHarness();
  const admin = await createAdmin(h);
  adminToken = admin.token;
  adminId = admin.user.id;
  alice = await person('Alice');
  bob = await person('Bob');
  carol = await person('Carol');
  await drain(); // setup events
});
afterAll(() => h.close());

describe('comments', () => {
  it('tells mentioned people, and nobody who can’t see the item', async () => {
    const doc = await folder(alice, 'Plans');
    await share(alice, doc, bob.id);
    await comment(alice, doc, `@{${bob.id}} and @{${carol.id}}, thoughts?`);
    await drain();
    const [n] = (await inbox(bob)).items;
    expect(n).toMatchObject({
      type: 'comment.mention',
      text: 'Alice mentioned you in a comment on “Plans”',
      excerpt: '@Bob and @Carol, thoughts?',
      link: `/files?open=${doc}&panel=comments`,
      read: false,
    });
    expect((await inbox(carol)).items).toHaveLength(0);
  });

  it('merges new comments for the people in a conversation into one notification', async () => {
    const doc = await folder(alice, 'Budget');
    await share(alice, doc, bob.id);
    await comment(bob, doc, 'First pass done');
    await drain();
    // Alice made the folder, so she hears about Bob's comment.
    expect((await inbox(alice)).items[0]).toMatchObject({
      type: 'comment.reply',
      text: 'Bob commented on “Budget”',
    });
    await comment(alice, doc, 'Thanks');
    await comment(alice, doc, 'One more thing');
    await drain();
    const replies = (await inbox(bob)).items.filter((i) => i.type === 'comment.reply');
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ count: 2, text: '2 new comments on “Budget”' });
  });

  it('re-checks access when delivering: lost access means no notification', async () => {
    const doc = await folder(alice, 'Revoked');
    const grant = await share(alice, doc, carol.id);
    await comment(alice, doc, `@{${carol.id}} please review`);
    await call(h, 'DELETE', `/access/grants/${grant}`, { token: alice.token });
    const before = (await inbox(carol)).items.length;
    await drain();
    expect((await inbox(carol)).items.length).toBe(before);
  });
});

describe('sharing', () => {
  it('tells people (and group members) about new access, not role changes', async () => {
    const group = (
      await call(h, 'POST', '/groups', { token: adminToken, body: { name: `Team ${Date.now()}` } })
    ).json<{ id: string }>().id;
    await call(h, 'PUT', `/groups/${group}/members/${carol.id}`, {
      token: adminToken,
      body: { role: 'member' },
    });
    const doc = await folder(alice, 'Roadmap');
    await share(alice, doc, group, 'viewer', 'group');
    await drain();
    expect((await inbox(carol)).items[0]).toMatchObject({
      type: 'share.received',
      text: expect.stringMatching(/^Alice shared “Roadmap” with Team /) as unknown,
      link: `/files?open=${doc}`,
    });
    const count = (await inbox(carol)).items.length;
    await share(alice, doc, group, 'editor', 'group'); // a role change
    await drain();
    expect((await inbox(carol)).items.length).toBe(count);
  });

  it('tells a link’s creator about uploads through it, merged', async () => {
    const drop = await folder(alice, 'Inbox');
    const { url } = (
      await call(h, 'POST', '/sharing/links', {
        token: alice.token,
        body: { nodeId: drop, scope: 'upload' },
      })
    ).json<{ url: string }>();
    const token = url.split('/s/')[1]!;
    const ip = randomIp();
    const jar: Record<string, string> = {};
    const guest = async (method: 'POST' | 'PUT', path: string, payload: string) => {
      const res = await h.app.inject({
        method,
        url: `/api/v1/public/links/${token}${path}`,
        headers: {
          'x-forwarded-for': ip,
          origin: 'http://cloud.test',
          'content-type': method === 'PUT' ? 'text/plain' : 'application/json',
        },
        cookies: jar,
        payload,
      });
      for (const c of res.cookies) jar[c.name] = c.value;
      return res;
    };
    await guest('POST', '/open', '{}');
    expect((await guest('PUT', '/upload?name=a.txt', 'one')).statusCode).toBe(201);
    expect((await guest('PUT', '/upload?name=b.txt', 'two')).statusCode).toBe(201);
    await drain();
    const uploads = (await inbox(alice)).items.filter((i) => i.type === 'link.upload');
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({
      count: 2,
      text: '2 files were uploaded to “Inbox” through your link',
      link: `/files?open=${drop}`,
    });
  });
});

describe('quota and administration', () => {
  it('warns when storage is nearly full, once a week at most', async () => {
    await withSystem(h.db.db, (tx) =>
      tx.update(schema.spaces).set({ quotaBytes: 100 }).where(eq(schema.spaces.id, carol.space)),
    );
    const put = (name: string) =>
      h.app.inject({
        method: 'PUT',
        url: `/api/v1/files/content?spaceId=${carol.space}&name=${name}`,
        headers: { authorization: `Bearer ${carol.token}`, 'content-type': 'text/plain' },
        payload: 'x'.repeat(46),
      });
    expect((await put('one.txt')).statusCode).toBe(201);
    expect((await put('two.txt')).statusCode).toBe(201); // 92 of 100 bytes
    await drain();
    const warnings = (await inbox(carol)).items.filter((i) => i.type === 'quota.warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.text).toBe('Your storage is 92% full');
  });

  it('tells administrators when the office server stops answering', async () => {
    const { publishEvent } = await import('@keepbox/queue');
    await withSystem(h.db.db, (tx) =>
      publishEvent(tx, 'admin.office.health@v1', { ok: false, message: 'connection refused' }),
    );
    await drain();
    const mine = await withSystem(h.db.db, (tx) =>
      tx.select().from(schema.notifications).where(eq(schema.notifications.userId, adminId)),
    );
    expect(mine.some((n) => n.type === 'admin.alert')).toBe(true);
    expect((await inbox(alice)).items.some((i) => i.type === 'admin.alert')).toBe(false);
  });
});

describe('the bell', () => {
  it('lists, counts, marks read and dismisses only your own', async () => {
    const before = await inbox(bob);
    expect(before.unread).toBeGreaterThan(0);
    const first = before.items[0]!;
    // Someone else can't touch it, even straight against the database.
    expect(
      (await call(h, 'DELETE', `/notifications/${first.id}`, { token: carol.token })).statusCode,
    ).toBe(404);
    const peek = await withPrincipal(h.db.db, carol.id, (tx) =>
      tx.select().from(schema.notifications).where(eq(schema.notifications.id, first.id)),
    );
    expect(peek).toHaveLength(0);

    await call(h, 'POST', '/notifications/read', { token: bob.token, body: { ids: [first.id] } });
    expect((await inbox(bob)).unread).toBe(before.unread - 1);
    await call(h, 'POST', '/notifications/read', { token: bob.token, body: {} });
    expect((await inbox(bob)).unread).toBe(0);
    expect(
      (await call(h, 'DELETE', `/notifications/${first.id}`, { token: bob.token })).statusCode,
    ).toBe(204);
    expect((await inbox(bob)).items.map((i) => i.id)).not.toContain(first.id);
  });

  it('follows preferences: off, or email only', async () => {
    const prefs = (await call(h, 'GET', '/notifications/preferences', { token: bob.token })).json<{
      emailFrequency: string;
      emailIncludeContent: boolean;
      types: Record<string, { app: boolean; email: boolean }>;
    }>();
    expect(prefs.emailFrequency).toBe('immediate');
    expect(prefs.emailIncludeContent).toBe(false);
    expect(prefs.types['comment.mention']).toEqual({ app: true, email: true });
    expect(prefs.types['comment.reply']).toEqual({ app: true, email: false });

    prefs.types['comment.mention'] = { app: false, email: false };
    const saved = await call(h, 'PUT', '/notifications/preferences', {
      token: bob.token,
      body: prefs,
    });
    expect(saved.statusCode).toBe(200);
    const doc = await folder(alice, 'Quiet');
    await share(alice, doc, bob.id);
    const mentions = async () =>
      (await inbox(bob)).items.filter((i) => i.type === 'comment.mention').length;
    const before = await mentions();
    await comment(alice, doc, `@{${bob.id}} hello`);
    await drain();
    // The share notification arrives; the mention doesn't.
    expect(await mentions()).toBe(before);
    expect((await inbox(bob)).items[0]!.type).toBe('share.received');

    prefs.types['comment.mention'] = { app: false, email: true };
    await call(h, 'PUT', '/notifications/preferences', { token: bob.token, body: prefs });
    await comment(alice, doc, `@{${bob.id}} by email only`);
    await drain();
    const row = await withSystem(h.db.db, (tx) =>
      tx.select().from(schema.notifications).where(eq(schema.notifications.userId, bob.id)),
    );
    const emailOnly = row.find(
      (r) => r.type === 'comment.mention' && r.data.excerpt === '@Bob by email only',
    );
    expect(emailOnly).toMatchObject({ emailState: 'pending' });
    expect(emailOnly?.readAt).not.toBeNull();
  });

  it('only lets you follow your own notifications live', async () => {
    const id = h.realtime.connect(bob.id, bob.sessionId, { write: () => {}, end: () => {} })!;
    const res = await call(h, 'PUT', `/realtime/${id}/topics`, {
      token: bob.token,
      body: { topics: [`notifications:${bob.id}`, `notifications:${alice.id}`] },
    });
    expect(res.json()).toEqual({
      accepted: [`notifications:${bob.id}`],
      denied: [`notifications:${alice.id}`],
    });
    h.realtime.disconnect(id);
  });
});

describe('email', () => {
  it('sends nothing until email is set up, and old notifications stop waiting', async () => {
    const sent: MailMessage[] = [];
    const mailer = new Mailer(
      h.db.db,
      'test-secret-'.padEnd(40, 'x'),
      createLogger({ service: 't', level: 'silent' }),
      {
        transport: (_config, msg) => {
          sent.push(msg);
          return Promise.resolve();
        },
      },
    );
    const log = createLogger({ service: 't', level: 'silent' });
    const pending = () =>
      withSystem(h.db.db, (tx) =>
        tx
          .select()
          .from(schema.notifications)
          .where(eq(schema.notifications.emailState, 'pending')),
      );
    expect((await pending()).length).toBeGreaterThan(0);
    const options = { publicUrl: 'http://cloud.test', instanceName: 'Test Cloud', quietMs: 0 };
    await deliverNotificationEmails(h.db.db, mailer, log, options);
    expect(sent).toHaveLength(0);
    expect((await pending()).length).toBeGreaterThan(0); // still waiting for email to be set up
    await deliverNotificationEmails(h.db.db, mailer, log, {
      ...options,
      now: new Date(Date.now() + 2 * 24 * 60 * 60_000),
    });
    expect(await pending()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('batches unread notifications into one email, without comment text by default', async () => {
    const sent: MailMessage[] = [];
    const mailer = new Mailer(
      h.db.db,
      'test-secret-'.padEnd(40, 'x'),
      createLogger({ service: 't', level: 'silent' }),
      {
        transport: (_config, msg) => {
          sent.push(msg);
          return Promise.resolve();
        },
      },
    );
    await withSystem(h.db.db, (tx) =>
      tx
        .insert(schema.mailer)
        .values({
          provider: 'smtp',
          fromName: 'Cloud',
          fromAddress: 'cloud@example.test',
          settings: {},
        })
        .onConflictDoNothing(),
    );
    const dave = await person('Dave');
    const doc = await folder(alice, 'Launch');
    await share(alice, doc, dave.id);
    await comment(alice, doc, `@{${dave.id}} secret launch date is Friday`);
    await drain();
    const log = createLogger({ service: 't', level: 'silent' });
    const options = { publicUrl: 'http://cloud.test', instanceName: 'Test Cloud', quietMs: 0 };

    await deliverNotificationEmails(h.db.db, mailer, log, options);
    const mine = sent.filter((m) => m.to === dave.email);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.subject).toBe('2 new notifications on Test Cloud');
    expect(mine[0]!.text).toContain('Alice shared “Launch” with you.');
    expect(mine[0]!.text).toContain('Alice mentioned you in a comment on “Launch”.');
    expect(mine[0]!.text).not.toContain('Friday');

    // Nothing twice; and something read in the app is never emailed.
    await deliverNotificationEmails(h.db.db, mailer, log, options);
    expect(sent.filter((m) => m.to === dave.email)).toHaveLength(1);
    await comment(alice, doc, `@{${dave.id}} read me in the app`);
    await drain();
    await call(h, 'POST', '/notifications/read', { token: dave.token, body: {} });
    await deliverNotificationEmails(h.db.db, mailer, log, options);
    expect(sent.filter((m) => m.to === dave.email)).toHaveLength(1);

    // With comment text switched on, the excerpt is included.
    const prefs = (await call(h, 'GET', '/notifications/preferences', { token: dave.token })).json<
      Record<string, unknown>
    >();
    await call(h, 'PUT', '/notifications/preferences', {
      token: dave.token,
      body: { ...prefs, emailIncludeContent: true },
    });
    await comment(alice, doc, `@{${dave.id}} the venue is booked`);
    await drain();
    await deliverNotificationEmails(h.db.db, mailer, log, options);
    const last = sent.filter((m) => m.to === dave.email).at(-1)!;
    expect(last.subject).toBe('Alice mentioned you in a comment on “Launch”');
    expect(last.text).toContain('“@Dave the venue is booked”');
    expect(last.text).toContain(`http://cloud.test/files?open=${doc}&panel=comments`);
  });
});
