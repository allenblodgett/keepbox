import { schema, withPrincipal, withSystem, type Database, type Tx } from '@keepbox/db';
import { defineHandler } from '@keepbox/queue';
import { openSecret, sealSecret } from '@keepbox/storage';
import { and, desc, eq, inArray, lte, sql } from 'drizzle-orm';
import { ACTIVITY_EVENT, WEBHOOK_EVENT_TYPES, type WebhookEventType } from './catalog.ts';
import { checkTargetUrl, send, TargetError } from './send.ts';
import { newSecret, signatureHeaders } from './sign.ts';

const PURPOSE = 'webhook-secret';
/** Retry delays after each failed attempt: about two days in all. */
const BACKOFF_MS = [
  60_000,
  5 * 60_000,
  30 * 60_000,
  2 * 3600_000,
  6 * 3600_000,
  12 * 3600_000,
  24 * 3600_000,
];
/** A webhook that keeps failing is switched off (its owner re-enables it). */
const DISABLE_AFTER_FAILURES = 15;
const LEASE_MS = 2 * 60_000;
/** Receivers sent to at once in a delivery run. */
const DELIVERY_LANES = 8;
/** No new sends start after this long in one run (well inside the lease; each send is ≤ 10 s). */
const TICK_BUDGET_MS = 60_000;

export type WebhookRow = typeof schema.webhooks.$inferSelect;
export type DeliveryRow = typeof schema.webhookDeliveries.$inferSelect;

export class WebhookError extends Error {
  override name = 'WebhookError';
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

export interface WebhookInput {
  name: string;
  url: string;
  events: WebhookEventType[];
  folderId: string | null;
  enabled: boolean;
  allowPrivate: boolean;
}

interface Logger {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
}

/** Webhooks, managed by their owner (CLOUD-53, ADR-0036). */
export class WebhookService {
  readonly #db: Database;
  readonly #appSecret: string;

  constructor(db: Database, appSecret: string) {
    this.#db = db;
    this.#appSecret = appSecret;
  }

  list(userId: string): Promise<WebhookRow[]> {
    return withPrincipal(this.#db, userId, (tx) =>
      tx.select().from(schema.webhooks).orderBy(schema.webhooks.name),
    );
  }

  /** Creates a webhook; its signing secret is returned this once. */
  async create(
    user: { id: string; isAdmin: boolean },
    input: WebhookInput,
  ): Promise<{ webhook: WebhookRow; secret: string }> {
    this.#check(user, input);
    const secret = newSecret();
    const [webhook] = await withPrincipal(this.#db, user.id, async (tx) => {
      if (input.folderId) await assertFolder(tx, input.folderId);
      return tx
        .insert(schema.webhooks)
        .values({
          ...this.#values(input),
          ownerId: user.id,
          secret: sealSecret(this.#appSecret, secret, PURPOSE),
        })
        .returning();
    });
    return { webhook: webhook!, secret };
  }

  async update(
    user: { id: string; isAdmin: boolean },
    id: string,
    input: WebhookInput,
  ): Promise<WebhookRow> {
    this.#check(user, input);
    const [row] = await withPrincipal(this.#db, user.id, async (tx) => {
      if (input.folderId) await assertFolder(tx, input.folderId);
      return tx
        .update(schema.webhooks)
        .set({
          ...this.#values(input),
          // Turning it back on starts with a clean slate.
          ...(input.enabled && { disabledReason: null, consecutiveFailures: 0 }),
          updatedAt: new Date(),
        })
        .where(eq(schema.webhooks.id, id))
        .returning();
    });
    if (!row) throw new WebhookError('Not Found', 404);
    return row;
  }

  async remove(userId: string, id: string) {
    const rows = await withPrincipal(this.#db, userId, (tx) =>
      tx
        .delete(schema.webhooks)
        .where(eq(schema.webhooks.id, id))
        .returning({ id: schema.webhooks.id }),
    );
    if (rows.length === 0) throw new WebhookError('Not Found', 404);
  }

  async rotateSecret(userId: string, id: string): Promise<string> {
    const secret = newSecret();
    const rows = await withPrincipal(this.#db, userId, (tx) =>
      tx
        .update(schema.webhooks)
        .set({ secret: sealSecret(this.#appSecret, secret, PURPOSE), updatedAt: new Date() })
        .where(eq(schema.webhooks.id, id))
        .returning({ id: schema.webhooks.id }),
    );
    if (rows.length === 0) throw new WebhookError('Not Found', 404);
    return secret;
  }

  async deliveries(userId: string, id: string): Promise<DeliveryRow[]> {
    return withPrincipal(this.#db, userId, (tx) =>
      tx
        .select()
        .from(schema.webhookDeliveries)
        .where(eq(schema.webhookDeliveries.webhookId, id))
        .orderBy(desc(schema.webhookDeliveries.createdAt))
        .limit(50),
    );
  }

  /** Sends a delivery again (from the log), right away. */
  async redeliver(userId: string, webhookId: string, deliveryId: string) {
    const rows = await withPrincipal(this.#db, userId, (tx) =>
      tx
        .update(schema.webhookDeliveries)
        .set({ status: 'pending', nextAttemptAt: new Date(), attempts: 0 })
        .where(
          and(
            eq(schema.webhookDeliveries.id, deliveryId),
            eq(schema.webhookDeliveries.webhookId, webhookId),
          ),
        )
        .returning({ id: schema.webhookDeliveries.id }),
    );
    if (rows.length === 0) throw new WebhookError('Not Found', 404);
  }

  /** Queues a "ping" for the owner to check their receiver. */
  async ping(userId: string, id: string) {
    const [hook] = await withPrincipal(this.#db, userId, (tx) =>
      tx.select().from(schema.webhooks).where(eq(schema.webhooks.id, id)),
    );
    if (!hook) throw new WebhookError('Not Found', 404);
    const key = `ping:${crypto.randomUUID()}`;
    await withSystem(this.#db, (tx) =>
      tx.insert(schema.webhookDeliveries).values({
        webhookId: hook.id,
        eventKey: key,
        eventType: 'ping',
        payload: envelope(key, 'ping', {
          message: 'Hello from Keepbox',
          webhook: { id: hook.id, name: hook.name },
        }),
      }),
    );
  }

  #check(user: { isAdmin: boolean }, input: WebhookInput) {
    if (input.allowPrivate && !user.isAdmin)
      throw new WebhookError('Only administrators can let a webhook reach private networks', 403);
    try {
      checkTargetUrl(input.url, input.allowPrivate);
    } catch (err) {
      throw new WebhookError((err as Error).message);
    }
    for (const e of input.events)
      if (!WEBHOOK_EVENT_TYPES.includes(e)) throw new WebhookError(`Unknown event “${e}”`);
  }

  #values(input: WebhookInput) {
    return {
      name: input.name.trim().slice(0, 100),
      url: input.url.trim(),
      events: [...new Set(input.events)].filter((e) => e !== 'ping'),
      folderId: input.folderId,
      enabled: input.enabled,
      allowPrivate: input.allowPrivate,
    };
  }

  // ---- worker side ------------------------------------------------------------------

  /** Turns domain events into deliveries for the webhooks that may see them. */
  handlers(publicUrl: string) {
    return [
      defineHandler({
        name: 'webhooks.activity',
        event: 'activity.recorded@v1',
        handle: async ({ tx, event }) => {
          const [a] = await tx
            .select({ e: schema.activityEvents, actorName: schema.users.displayName })
            .from(schema.activityEvents)
            .leftJoin(schema.users, eq(schema.users.id, schema.activityEvents.actorId))
            .where(eq(schema.activityEvents.id, event.payload.activityId));
          if (!a) return;
          const type = ACTIVITY_EVENT[a.e.action];
          if (!type) return;
          const data = {
            item: {
              id: a.e.nodeId,
              kind: a.e.kind,
              name: a.e.name,
              spaceId: a.e.spaceId,
              parentId: a.e.parentId,
              parentName: a.e.parentName,
              url: new URL(`/files?open=${a.e.nodeId}`, publicUrl).toString(),
            },
            actor:
              a.e.actorKind === 'user' && a.e.actorId
                ? { kind: 'user', id: a.e.actorId, name: a.actorName }
                : { kind: a.e.actorKind },
            details: { ...a.e.data, ...(a.e.count > 1 && { saves: a.e.count }) },
          };
          await this.#fanOut(
            tx,
            type,
            `activity:${a.e.id}:${event.payload.count}`,
            data,
            async (hook) => {
              // Things inside the folder (not the folder itself).
              if (
                hook.folderId &&
                (!a.e.path.includes(hook.folderId) || a.e.nodeId === hook.folderId)
              )
                return false;
              // What the owner can see now (the activity feed's own rules, ADR-0029).
              const seen = await withPrincipal(this.#db, hook.ownerId, (ptx) =>
                ptx
                  .select({ id: schema.activityEvents.id })
                  .from(schema.activityEvents)
                  .where(eq(schema.activityEvents.id, a.e.id)),
              );
              return seen.length > 0;
            },
          );
        },
      }),
      defineHandler({
        name: 'webhooks.photo',
        event: 'media.asset.created@v1',
        handle: async ({ tx, event }) => {
          const [asset] = await tx
            .select()
            .from(schema.assets)
            .where(eq(schema.assets.id, event.payload.assetId));
          if (!asset) return;
          const data = {
            item: {
              id: asset.id,
              kind: asset.kind,
              name: asset.originalName,
              spaceId: asset.spaceId,
              url: new URL(`/photos?open=${asset.id}`, publicUrl).toString(),
            },
            actor: event.actorId ? { kind: 'user', id: event.actorId } : { kind: 'system' },
          };
          await this.#fanOut(tx, 'photo.added', `asset:${asset.id}`, data, async (hook) => {
            if (hook.folderId) return false; // folder filters are for files
            const visible = await withPrincipal(this.#db, hook.ownerId, (ptx) =>
              ptx
                .select({ id: schema.assets.id })
                .from(schema.assets)
                .where(eq(schema.assets.id, asset.id)),
            );
            return visible.length > 0;
          });
        },
      }),
    ];
  }

  async #fanOut(
    tx: Tx,
    type: WebhookEventType,
    eventKey: string,
    data: Record<string, unknown>,
    mayReceive: (hook: WebhookRow) => Promise<boolean>,
  ) {
    const hooks = await tx
      .select()
      .from(schema.webhooks)
      .where(
        and(
          eq(schema.webhooks.enabled, true),
          sql`(cardinality(${schema.webhooks.events}) = 0 or ${type} = any(${schema.webhooks.events}))`,
        ),
      );
    for (const hook of hooks) {
      if (!(await mayReceive(hook))) continue;
      await tx
        .insert(schema.webhookDeliveries)
        .values({
          webhookId: hook.id,
          eventKey,
          eventType: type,
          payload: envelope(eventKey, type, data),
        })
        .onConflictDoNothing();
    }
  }

  /**
   * Sends deliveries that are due (run every few seconds). Each is leased
   * before sending, so several workers never send the same one, and a
   * crash just lets the lease run out.
   */
  async deliverDue(log: Logger, limit = 25): Promise<{ sent: number; failed: number }> {
    const due = await withSystem(this.#db, (tx) =>
      tx
        .update(schema.webhookDeliveries)
        .set({ nextAttemptAt: new Date(Date.now() + LEASE_MS) })
        .where(
          inArray(
            schema.webhookDeliveries.id,
            sql`(select d.id from integrations.webhook_deliveries d
                 join integrations.webhooks w on w.id = d.webhook_id
                 where d.status = 'pending' and d.next_attempt_at <= now() and w.enabled
                 order by d.next_attempt_at limit ${limit} for update of d skip locked)`,
          ),
        )
        .returning(),
    );
    let sent = 0;
    let failed = 0;
    // Receivers in parallel (a slow one can't hold up the rest), each one's
    // deliveries in order. Every send has a hard deadline; past the tick's
    // budget, or after a receiver fails, what's left stays leased and is
    // picked up again when the lease runs out (attempts aren't counted).
    const byHook = new Map<string, typeof due>();
    for (const d of due) byHook.set(d.webhookId, [...(byHook.get(d.webhookId) ?? []), d]);
    const queue = [...byHook.values()];
    const startedAt = Date.now();
    await Promise.all(
      Array.from({ length: Math.min(DELIVERY_LANES, queue.length) }, async () => {
        for (let batch = queue.shift(); batch; batch = queue.shift()) {
          for (const d of batch) {
            if (Date.now() - startedAt > TICK_BUDGET_MS) return;
            const ok = await this.#deliver(d, log);
            if (ok === true) sent++;
            else if (ok === false) {
              failed++;
              break;
            }
          }
        }
      }),
    );
    return { sent, failed };
  }

  /** Sends one leased delivery and records the outcome; null when its webhook is gone. */
  async #deliver(
    d: typeof schema.webhookDeliveries.$inferSelect,
    log: Logger,
  ): Promise<boolean | null> {
    const [hook] = await withSystem(this.#db, (tx) =>
      tx.select().from(schema.webhooks).where(eq(schema.webhooks.id, d.webhookId)),
    );
    if (!hook) return null;
    const body = JSON.stringify(d.payload);
    let ok = false;
    let status: number | null = null;
    let error: string | null = null;
    let ms: number | null = null;
    try {
      const secret = openSecret(this.#appSecret, hook.secret, PURPOSE);
      // The event's own ID, so receivers can drop retries they already handled.
      const result = await send(hook.url, signatureHeaders(secret, d.eventKey, body), body, {
        allowPrivate: hook.allowPrivate,
      });
      status = result.status;
      ms = result.ms;
      ok = status >= 200 && status < 300;
      if (!ok) error = `HTTP ${status}${result.excerpt ? `: ${result.excerpt.slice(0, 200)}` : ''}`;
    } catch (err) {
      error = (err as Error).message.slice(0, 300);
      if (err instanceof TargetError) error = `Refused: ${error}`;
    }
    const attempts = d.attempts + 1;
    const giveUp = !ok && attempts > BACKOFF_MS.length;
    await withSystem(this.#db, async (tx) => {
      await tx
        .update(schema.webhookDeliveries)
        .set({
          status: ok ? 'delivered' : giveUp ? 'failed' : 'pending',
          attempts,
          lastAttemptAt: new Date(),
          lastStatus: status,
          lastError: error,
          durationMs: ms,
          nextAttemptAt: new Date(Date.now() + (ok || giveUp ? 0 : BACKOFF_MS[attempts - 1]!)),
        })
        .where(eq(schema.webhookDeliveries.id, d.id));
      const failures = ok ? 0 : hook.consecutiveFailures + 1;
      await tx
        .update(schema.webhooks)
        .set({
          consecutiveFailures: failures,
          lastDeliveryAt: new Date(),
          ...(failures >= DISABLE_AFTER_FAILURES && {
            enabled: false,
            disabledReason: `Turned off after ${failures} failed deliveries in a row (last: ${error ?? 'error'})`,
          }),
        })
        .where(eq(schema.webhooks.id, hook.id));
    });
    if (!ok) log.warn({ webhook: hook.id, attempts, error }, 'webhook delivery failed');
    return ok;
  }

  /** Delivery logs are kept 30 days. */
  async prune(): Promise<number> {
    const rows = await withSystem(this.#db, (tx) =>
      tx
        .delete(schema.webhookDeliveries)
        .where(
          and(
            lte(schema.webhookDeliveries.createdAt, new Date(Date.now() - 30 * 86_400_000)),
            sql`${schema.webhookDeliveries.status} <> 'pending'`,
          ),
        )
        .returning({ id: schema.webhookDeliveries.id }),
    );
    return rows.length;
  }
}

/** Every payload: what happened, when, and the details (version 1). */
function envelope(id: string, type: string, data: Record<string, unknown>) {
  return { id, type, version: 1, timestamp: new Date().toISOString(), data };
}

async function assertFolder(tx: Tx, folderId: string) {
  const [node] = await tx
    .select({ kind: schema.nodes.kind })
    .from(schema.nodes)
    .where(eq(schema.nodes.id, folderId));
  if (!node || node.kind !== 'folder')
    throw new WebhookError('That folder doesn’t exist, or you can’t see it');
}
