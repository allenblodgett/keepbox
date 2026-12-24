import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, id } from './_shared.ts';
import { users } from './identity.ts';

/** `notifications` schema: what each person is told, in the app and by email (CLOUD-48). */
export const notificationsSchema = pgSchema('notifications');

export const NOTIFICATION_TYPES = [
  'comment.mention',
  'comment.reply',
  'share.received',
  'link.upload',
  'quota.warning',
  'admin.alert',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const EMAIL_STATES = ['none', 'pending', 'sent', 'skipped'] as const;
export const EMAIL_FREQUENCIES = ['off', 'immediate', 'daily'] as const;
export type EmailFrequency = (typeof EMAIL_FREQUENCIES)[number];

export const notifications = notificationsSchema.table(
  'notifications',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type', { enum: NOTIFICATION_TYPES }).notNull(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    resourceType: text('resource_type'),
    resourceId: uuid('resource_id'),
    /** What to show, captured when it happened (names, an excerpt, where to go). */
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    /** Unread notifications with the same key are merged ("3 new comments on …"). */
    groupKey: text('group_key'),
    count: integer('count').notNull().default(1),
    createdAt: createdAt(),
    /** Last time something was added to it (merged notifications move to the top). */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp('read_at', { withTimezone: true }),
    emailState: text('email_state', { enum: EMAIL_STATES }).notNull().default('none'),
    emailedAt: timestamp('emailed_at', { withTimezone: true }),
  },
  (t) => [
    index('notifications_user_idx').on(t.userId, t.updatedAt),
    index('notifications_email_pending_idx')
      .on(t.userId)
      .where(sql`${t.emailState} = 'pending'`),
    uniqueIndex('notifications_unread_group_unique')
      .on(t.userId, t.groupKey)
      .where(sql`${t.readAt} is null and ${t.groupKey} is not null`),
    check(
      'notifications_email_state_valid',
      sql`${t.emailState} in ('none', 'pending', 'sent', 'skipped')`,
    ),
  ],
);

/** Each person's choices. A missing row means the defaults. */
export const notificationPreferences = notificationsSchema.table(
  'preferences',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    emailFrequency: text('email_frequency', { enum: EMAIL_FREQUENCIES })
      .notNull()
      .default('immediate'),
    /** Put comment text in emails. Off by default: email leaves the installation. */
    emailIncludeContent: boolean('email_include_content').notNull().default(false),
    /** Per-type overrides of the defaults: `{ "comment.reply": { "app": true, "email": false } }`. */
    types: jsonb('types')
      .$type<Partial<Record<NotificationType, { app?: boolean; email?: boolean }>>>()
      .notNull()
      .default({}),
    lastDigestAt: timestamp('last_digest_at', { withTimezone: true }),
  },
  (t) => [
    check(
      'preferences_email_frequency_valid',
      sql`${t.emailFrequency} in ('off', 'immediate', 'daily')`,
    ),
  ],
);
