import { schema, withSystem, type Database } from '@keepbox/db';
import type { Logger } from '@keepbox/logger';
import { asc, inArray, isNull, sql } from 'drizzle-orm';
import type { EventEnvelope, EventType } from './events.ts';
import { routes, type QueueName, type Queues } from './queues.ts';

/**
 * Moves one batch of unpublished outbox rows onto their queues and returns how
 * many it handled.
 *
 * - Concurrent relays don't collide: rows are claimed with FOR UPDATE SKIP LOCKED.
 * - Each job ID is the event ID. If the relay dies after enqueueing but before
 *   committing, the retried enqueue is ignored by BullMQ as a duplicate.
 * - Delivery is at-least-once; handlers make it effectively-once (see worker.ts).
 */
export async function relayOutboxBatch(
  db: Database,
  queues: Queues,
  options: {
    batchSize?: number;
    logger?: Logger;
    /** Which queues receive each event type (defaults to the real routing table). */
    routes?: Partial<Record<string, readonly QueueName[]>>;
  } = {},
): Promise<number> {
  const table = options.routes ?? routes;
  const { batchSize = 100, logger } = options;
  return withSystem(db, async (tx) => {
    const rows = await tx
      .select()
      .from(schema.outbox)
      .where(isNull(schema.outbox.publishedAt))
      .orderBy(asc(schema.outbox.occurredAt))
      .limit(batchSize)
      .for('update', { skipLocked: true });
    if (rows.length === 0) return 0;

    for (const row of rows) {
      const type = row.type as EventType;
      const envelope = {
        eventId: row.id,
        type,
        payload: row.payload,
        actorId: row.actorId,
        occurredAt: row.occurredAt.toISOString(),
      } as EventEnvelope;
      const targets = table[type] ?? [];
      if (!(type in table)) logger?.warn({ eventId: row.id, type }, 'event type has no routes');
      for (const name of targets) {
        const queue = queues.get(name);
        if (!queue) throw new Error(`queue ${name} is not configured`);
        await queue.add(type, envelope, { jobId: row.id });
      }
      logger?.debug({ eventId: row.id, type, queues: targets }, 'event relayed');
    }

    await tx
      .update(schema.outbox)
      .set({ publishedAt: sql`now()`, attempts: sql`${schema.outbox.attempts} + 1` })
      .where(
        inArray(
          schema.outbox.id,
          rows.map((r) => r.id),
        ),
      );
    return rows.length;
  });
}

export interface OutboxRelay {
  stop: () => Promise<void>;
}

/**
 * Polls the outbox until stopped. It drains back-to-back while there is work,
 * and waits `idleMs` when the outbox is empty or a batch failed.
 */
export function startOutboxRelay(
  db: Database,
  queues: Queues,
  options: { logger: Logger; idleMs?: number; batchSize?: number },
): OutboxRelay {
  const { logger, idleMs = 500, batchSize } = options;
  let stopped = false;
  let wake: (() => void) | undefined;

  const loop = (async () => {
    while (!stopped) {
      let handled = 0;
      try {
        handled = await relayOutboxBatch(db, queues, { logger, ...(batchSize && { batchSize }) });
      } catch (err) {
        logger.error({ err }, 'outbox relay batch failed; will retry');
      }
      if (handled === 0 && !stopped) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, idleMs);
        });
      }
    }
  })();

  return {
    stop: async () => {
      stopped = true;
      wake?.();
      await loop;
    },
  };
}
