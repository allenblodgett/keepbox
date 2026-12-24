import { sql } from 'drizzle-orm';
import { check, index, pgSchema, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { createdAt, id } from './_shared.ts';
import { users } from './identity.ts';

/** `comments` schema: discussion on files, folders, photos and albums (CLOUD-47). */
export const commentsSchema = pgSchema('comments');

/** What can be commented on: the grantable content types of the authz engine. */
export const COMMENTABLE_TYPES = [
  'files.node',
  'media.asset',
  'media.album',
  'pages.page',
] as const;
export type CommentableType = (typeof COMMENTABLE_TYPES)[number];

export const comments = commentsSchema.table(
  'comments',
  {
    id: id(),
    resourceType: text('resource_type', { enum: COMMENTABLE_TYPES }).notNull(),
    /** A reference by ID (ADR-0005); triggers remove comments with their resource. */
    resourceId: uuid('resource_id').notNull(),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    /** Plain text. A mention is written `@{<user id>}` and shown with the person's name. */
    body: text('body').notNull(),
    /** People mentioned who can see the resource (others are written as plain text). */
    mentions: uuid('mentions')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    createdAt: createdAt(),
    editedAt: timestamp('edited_at', { withTimezone: true }),
  },
  (t) => [
    index('comments_resource_idx').on(t.resourceType, t.resourceId, t.createdAt),
    check('comments_body_length', sql`length(${t.body}) between 1 and 10000`),
    check(
      'comments_resource_type_valid',
      sql`${t.resourceType} in ('files.node', 'media.asset', 'media.album', 'pages.page')`,
    ),
  ],
);

/** When each person last read a resource's comments (unread counts). */
export const commentReads = commentsSchema.table(
  'reads',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    resourceType: text('resource_type').notNull(),
    resourceId: uuid('resource_id').notNull(),
    readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.resourceType, t.resourceId] })],
);
