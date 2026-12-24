import { index, integer, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { id } from './_shared.ts';

/**
 * `activity` schema: what happened to files and folders, and who did it
 * (CLOUD-49). Written by triggers, so every path (web, WebDAV, office saves,
 * public links, the worker) is recorded the same way.
 */
export const activitySchema = pgSchema('activity');

export const ACTIVITY_ACTIONS = [
  'created',
  'updated',
  'renamed',
  'moved',
  'trashed',
  'restored',
  'deleted',
  'shared',
  'unshared',
  'link_created',
  'commented',
] as const;
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number];

export const activityEvents = activitySchema.table(
  'events',
  {
    id: id(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    action: text('action', { enum: ACTIVITY_ACTIONS }).notNull(),
    /** The person who did it; null for public links and the system (see `actorKind`). */
    actorId: uuid('actor_id'),
    actorKind: text('actor_kind', { enum: ['user', 'link', 'system'] }).notNull(),
    spaceId: uuid('space_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    /** The folders above it and the item itself, at the time: who may see the event. */
    path: uuid('path').array().notNull(),
    kind: text('kind', { enum: ['folder', 'file', 'page'] }).notNull(),
    /** Its name then, so events stay readable after renames and deletion. */
    name: text('name').notNull(),
    parentId: uuid('parent_id'),
    parentName: text('parent_name'),
    /** Action details: old name, old folder, who it was shared with, a comment excerpt. */
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    /** Repeated saves by one person within minutes count as one event. */
    count: integer('count').notNull().default(1),
  },
  (t) => [
    index('activity_events_at_idx').on(t.at),
    index('activity_events_space_idx').on(t.spaceId, t.at),
    index('activity_events_node_idx').on(t.nodeId, t.at),
    index('activity_events_path_idx').using('gin', t.path),
  ],
);
