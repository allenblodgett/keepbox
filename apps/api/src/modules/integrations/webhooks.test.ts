import { createServer, type Server } from 'node:http';
import { schema, withSystem } from '@keepbox/db';
import { createLogger } from '@keepbox/logger';
import type { EventEnvelope } from '@keepbox/queue';
import { verifySignature, WebhookService } from '@keepbox/webhooks';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  type Harness,
} from '../../../test/harness.ts';

/** Webhooks (CLOUD-53): signed deliveries of what the owner can see. */
let h: Harness;
let service: WebhookService;
let receiver: Server;
let receiverUrl: string;
let status = 200;
const received: { headers: Record<string, string>; body: string }[] = [];
const log = createLogger({ service: 'webhook-test', level: 'silent' });

interface P {
  id: string;
  token: string;
  space: string;
}
let admin: P;
let bob: P;

async function person(adminToken: string, name: string): Promise<P> {
  const { email, id } = await createUser(h, adminToken, name);
  const token = (await login(h, email)).token;
  const spaces = (await call(h, 'GET', '/spaces', { token })).json<
    { id: string; kind: string }[]
  >();
  return { id, token, space: spaces.find((s) => s.kind === 'personal')!.id };
}
const folder = async (p: P, name: string, parentId?: string) =>
  (
    await call(h, 'POST', '/files/folders', {
      token: p.token,
      body: { spaceId: p.space, name, ...(parentId && { parentId }) },
    })
  ).json<{
    id: string;
  }>().id;

/** Runs the worker's webhook handlers over new outbox events. */
const seen = new Set<string>();
async function drain() {
  const handlers = service.handlers('http://cloud.test');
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
      const handle = handler.handle as (ctx: object) => Promise<void>;
      await withSystem(h.db.db, (tx) =>
        handle({ tx, event, prepared: undefined, attempt: 1, log }),
      );
    }
  }
}
const deliveriesOf = (webhookId: string) =>
  withSystem(h.db.db, (tx) =>
    tx
      .select()
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.webhookId, webhookId)),
  );

beforeAll(async () => {
  h = await createHarness();
  service = new WebhookService(h.db.db, 'test-secret-'.padEnd(40, 'x'));
  receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      received.push({ headers: req.headers as Record<string, string>, body });
      res.writeHead(status).end(status === 200 ? 'ok' : 'nope');
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/hook`;
  const a = await createAdmin(h);
  const spaces = (await call(h, 'GET', '/spaces', { token: a.token })).json<
    { id: string; kind: string }[]
  >();
  admin = { id: a.user.id, token: a.token, space: spaces.find((s) => s.kind === 'personal')!.id };
  bob = await person(admin.token, 'Bob');
  await drain(); // setup noise
});
afterAll(async () => {
  receiver.close();
  await h.close();
});

describe('deliveries', () => {
  it('delivers signed events about a folder to a private target an administrator allowed', async () => {
    const watched = await folder(admin, 'Inbox');
    const res = await call(h, 'POST', '/webhooks', {
      token: admin.token,
      body: {
        name: 'n8n',
        url: receiverUrl,
        events: ['file.created'],
        folderId: watched,
        allowPrivate: true,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const { webhook, secret } = res.json<{ webhook: { id: string }; secret: string }>();
    expect(secret).toMatch(/^whsec_/);

    await folder(admin, 'Report.pdf', watched);
    await folder(admin, 'Elsewhere'); // outside the folder: not delivered
    await drain();
    received.length = 0;
    expect(await service.deliverDue(log)).toEqual({ sent: 1, failed: 0 });
    expect(received).toHaveLength(1);
    const got = received[0]!;
    expect(verifySignature(secret, got.headers, got.body)).toBe(true);
    const payload = JSON.parse(got.body) as {
      type: string;
      version: number;
      data: { item: { name: string; parentId: string; url: string } };
    };
    expect(payload).toMatchObject({
      type: 'file.created',
      version: 1,
      data: { item: { name: 'Report.pdf', parentId: watched } },
    });
    expect(payload.data.item.url).toMatch(/^http:\/\/cloud\.test\/files\?open=/);
    const log1 = (
      await call(h, 'GET', `/webhooks/${webhook.id}/deliveries`, { token: admin.token })
    ).json<{ status: string; lastStatus: number }[]>();
    expect(log1[0]).toMatchObject({ status: 'delivered', lastStatus: 200 });
  });

  it('retries failures with backoff, and turns a webhook off after many', async () => {
    const res = await call(h, 'POST', '/webhooks', {
      token: admin.token,
      body: { name: 'Flaky', url: receiverUrl, events: ['ping'], allowPrivate: true },
    });
    const id = res.json<{ webhook: { id: string } }>().webhook.id;
    status = 500;
    await call(h, 'POST', `/webhooks/${id}/ping`, { token: admin.token });
    await service.deliverDue(log);
    const [d] = await deliveriesOf(id);
    expect(d).toMatchObject({ status: 'pending', attempts: 1, lastStatus: 500 });
    expect(d!.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(50_000);

    // Many failures in a row: switched off, with the reason.
    await withSystem(h.db.db, (tx) =>
      tx.update(schema.webhooks).set({ consecutiveFailures: 14 }).where(eq(schema.webhooks.id, id)),
    );
    await withSystem(h.db.db, (tx) =>
      tx
        .update(schema.webhookDeliveries)
        .set({ nextAttemptAt: new Date() })
        .where(eq(schema.webhookDeliveries.webhookId, id)),
    );
    await service.deliverDue(log);
    const [hook] = (await call(h, 'GET', '/webhooks', { token: admin.token }))
      .json<{ id: string; enabled: boolean; disabledReason: string }[]>()
      .filter((w) => w.id === id);
    expect(hook).toMatchObject({ enabled: false });
    expect(hook!.disabledReason).toMatch(/15 failed deliveries/);

    // Fixed and back on: redeliver goes through.
    status = 200;
    const put = await call(h, 'PUT', `/webhooks/${id}`, {
      token: admin.token,
      body: {
        name: 'Flaky',
        url: receiverUrl,
        events: ['ping'],
        allowPrivate: true,
        enabled: true,
      },
    });
    expect(put.statusCode).toBe(200);
    const [again] = await deliveriesOf(id);
    await call(h, 'POST', `/webhooks/${id}/deliveries/${again!.id}/redeliver`, {
      token: admin.token,
    });
    await service.deliverDue(log);
    expect((await deliveriesOf(id))[0]).toMatchObject({ status: 'delivered' });
  });
});

describe('who gets what', () => {
  it('only tells the owner about things they can see', async () => {
    const res = await call(h, 'POST', '/webhooks', {
      token: bob.token,
      body: { name: 'Bob’s hook', url: 'https://hooks.example.test/bob', events: ['file.created'] },
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = res.json<{ webhook: { id: string } }>().webhook.id;

    const privateFolder = await folder(admin, 'Admin only');
    await folder(admin, 'secret.txt', privateFolder);
    await drain();
    expect(await deliveriesOf(id)).toHaveLength(0);

    await call(h, 'POST', `/access/files.node/${privateFolder}`, {
      token: admin.token,
      body: { principalType: 'user', principalId: bob.id, role: 'viewer' },
    });
    await folder(admin, 'now-visible.txt', privateFolder);
    await drain();
    const rows = await deliveriesOf(id);
    expect(
      rows.map((r) => (r.payload as { data: { item: { name: string } } }).data.item.name),
    ).toEqual(['now-visible.txt']);
  });

  it('keeps personal webhooks off private networks', async () => {
    const http = await call(h, 'POST', '/webhooks', {
      token: bob.token,
      body: { name: 'x', url: 'http://127.0.0.1/hook' },
    });
    expect(http.statusCode).toBe(400);
    const allow = await call(h, 'POST', '/webhooks', {
      token: bob.token,
      body: { name: 'x', url: 'http://192.168.1.10/hook', allowPrivate: true },
    });
    expect(allow.statusCode).toBe(403);
    // A public-looking https address that resolves to a private one is refused at delivery.
    const sneaky = await call(h, 'POST', '/webhooks', {
      token: bob.token,
      body: { name: 'Sneaky', url: 'https://127.0.0.1:1/hook' },
    });
    expect(sneaky.statusCode).toBe(201);
    const id = sneaky.json<{ webhook: { id: string } }>().webhook.id;
    await call(h, 'POST', `/webhooks/${id}/ping`, { token: bob.token });
    await service.deliverDue(log);
    expect((await deliveriesOf(id))[0]!.lastError).toMatch(/^Refused: .*private network/);
  });

  it('can be managed with an access token that has the webhooks scope', async () => {
    const t = await call(h, 'POST', '/auth/tokens', {
      token: bob.token,
      body: { name: 'n8n', scopes: ['webhooks'] },
    });
    const token = t.json<{ token: string }>().token;
    expect((await call(h, 'GET', '/webhooks', { token })).statusCode).toBe(200);
    expect(
      (await call(h, 'GET', '/webhooks/events', { token }))
        .json<{ type: string }[]>()
        .map((e) => e.type),
    ).toContain('photo.added');
    const files = await call(h, 'GET', `/files?spaceId=${bob.space}`, { token });
    expect(files.statusCode).toBe(403);
  });
});
