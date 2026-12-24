import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { id } from './_shared.ts';

/** `events` schema: the transactional outbox (ADR-0006). The relay arrives with CLOUD-13. */
export const events = pgSchema('events');

export const outbox = events.table(
  'outbox',
  {
    id: id(),
    /** Versioned event type, e.g. `files.node.created@v1`. */
    type: text('type').notNull(),
    payload: jsonb('payload').notNull(),
    /** The user whose action caused the event, or null for system work. */
    actorId: uuid('actor_id'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
  },
  (t) => [
    index('outbox_unpublished_idx')
      .on(t.occurredAt)
      .where(sql`${t.publishedAt} is null`),
  ],
);

/**
 * Idempotency ledger: a handler claims `(event_id, handler)` in the same
 * transaction as its effects. A redelivered event finds the claim and is skipped.
 */
export const processed = events.table(
  'processed',
  {
    eventId: uuid('event_id').notNull(),
    handler: text('handler').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.handler] })],
);

/**
 * Jobs that exhausted their retries. Kept in Postgres so they survive a Valkey
 * wipe and can be inspected and replayed by admins.
 */
export const deadLetters = events.table(
  'dead_letters',
  {
    id: id(),
    eventId: uuid('event_id').notNull(),
    queue: text('queue').notNull(),
    handler: text('handler').notNull(),
    payload: jsonb('payload').notNull(),
    error: text('error').notNull(),
    attempts: integer('attempts').notNull(),
    failedAt: timestamp('failed_at', { withTimezone: true }).notNull().defaultNow(),
    replayedAt: timestamp('replayed_at', { withTimezone: true }),
  },
  (t) => [
    index('dead_letters_pending_idx')
      .on(t.failedAt)
      .where(sql`${t.replayedAt} is null`),
  ],
);
