import { sql } from 'drizzle-orm';
import {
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
import { spaces } from './authz.ts';

/**
 * `sharing` schema: public links (CLOUD-21). A link is a `link` principal.
 * Its access is an ordinary grant (`authz.grants`, principal_type = 'link'),
 * so row-level security and the permission engine treat it like any other
 * grantee. Only a hash of the link token is stored. System-only table.
 */
export const sharing = pgSchema('sharing');

export const LINK_SCOPES = ['view', 'upload', 'edit'] as const;
export type LinkScope = (typeof LINK_SCOPES)[number];

export const links = sharing.table(
  'links',
  {
    id: id(),
    resourceType: text('resource_type', { enum: ['files.node', 'media.album'] }).notNull(),
    resourceId: uuid('resource_id').notNull(),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    /**
     * - `view`: browse, preview, download
     * - `upload`: file drop; add files to a folder without seeing its contents
     * - `edit`: view plus add, change, rename and delete
     */
    scope: text('scope', { enum: LINK_SCOPES }).notNull(),
    tokenHash: text('token_hash').notNull(),
    label: text('label'),
    /** Argon2id PHC string; null means no password. */
    passwordHash: text('password_hash'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdBy: uuid('created_by').notNull(),
    createdAt: createdAt(),
    accessCount: integer('access_count').notNull().default(0),
    lastAccessedAt: timestamp('last_accessed_at', { withTimezone: true }),
    /**
     * Wrong passwords since the last right one, from any visitor. Limits
     * guessing per link, whatever addresses the guesses come from.
     */
    failedAttempts: integer('failed_attempts').notNull().default(0),
    /** Password attempts are refused until then. */
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('links_token_hash_unique').on(t.tokenHash),
    index('links_resource_idx').on(t.resourceType, t.resourceId),
    check('links_scope_valid', sql`${t.scope} in ('view', 'upload', 'edit')`),
  ],
);

/**
 * Security-relevant events, starting with sharing (CLOUD-21); CLOUD-8 adds
 * the admin UI and more event types. Append-only for the application.
 */
export const audit = pgSchema('audit');

export const auditEvents = audit.table(
  'events',
  {
    id: id(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    /** e.g. `share.granted`, `share.revoked`, `link.created`, `link.revoked`, `link.opened`, `link.downloaded`. */
    action: text('action').notNull(),
    actorUserId: uuid('actor_user_id'),
    actorLinkId: uuid('actor_link_id'),
    resourceType: text('resource_type'),
    resourceId: uuid('resource_id'),
    details: jsonb('details')
      .notNull()
      .default(sql`'{}'::jsonb`),
    ip: text('ip'),
  },
  (t) => [
    index('audit_events_at_idx').on(t.at),
    index('audit_events_resource_idx').on(t.resourceType, t.resourceId),
    index('audit_events_actor_idx').on(t.actorUserId),
  ],
);
