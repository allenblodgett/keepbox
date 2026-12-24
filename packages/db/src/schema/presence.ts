import { sql } from 'drizzle-orm';
import { boolean, check, index, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from './identity.ts';

/** `presence` schema: who is online and what they're looking at (CLOUD-50). */
export const presenceSchema = pgSchema('presence');

/**
 * One row per open tab (realtime connection), kept by the API process that
 * holds it. Unlogged: it's live state, rebuilt as tabs reconnect after a
 * restart. Rows whose process died are swept when their heartbeat goes stale.
 */
export const presenceConnections = presenceSchema.table(
  'connections',
  {
    connectionId: uuid('connection_id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The view the tab shows (a realtime topic it follows), if it shares one. */
    topic: text('topic'),
    /** No keyboard or pointer use for a while, or the tab is in the background. */
    idle: boolean('idle').notNull().default(false),
    seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('presence_connections_topic_idx').on(t.topic),
    index('presence_connections_user_idx').on(t.userId),
  ],
);

export const AVAILABILITIES = ['auto', 'away', 'dnd', 'invisible'] as const;
export type Availability = (typeof AVAILABILITIES)[number];

/** Each person's chosen status and message. No row means "automatic", no message. */
export const userStatuses = presenceSchema.table(
  'statuses',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    availability: text('availability', { enum: AVAILABILITIES }).notNull().default('auto'),
    message: text('message'),
    /** When the status and message go back to automatic and nothing. */
    clearAt: timestamp('clear_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'statuses_availability_valid',
      sql`${t.availability} in ('auto', 'away', 'dnd', 'invisible')`,
    ),
    check('statuses_message_length', sql`${t.message} is null or length(${t.message}) <= 100`),
  ],
);
