import { sql } from 'drizzle-orm';
import { pools } from './storage.ts';
import {
  bigint,
  boolean,
  check,
  index,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, id, roleCheck, updatedAt, type Role } from './_shared.ts';
import { users } from './identity.ts';

/**
 * `authz` schema: groups, spaces and grants (ADR-0008). Every piece of content
 * lives in exactly one space. A user's personal space has only that user as a
 * member, so content is private by default. Team spaces have user and group
 * members. Grants give a principal access to one resource and its descendants.
 */
export const authz = pgSchema('authz');

export const groups = authz.table(
  'groups',
  {
    id: id(),
    name: text('name').notNull(),
    description: text('description'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('groups_name_unique').on(sql`lower(${t.name})`)],
);

export const groupMembers = authz.table(
  'group_members',
  {
    groupId: uuid('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['member', 'manager'] })
      .notNull()
      .default('member'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.groupId, t.userId] }),
    index('group_members_user_idx').on(t.userId),
    check('group_members_role_valid', sql`${t.role} in ('member', 'manager')`),
  ],
);

export const spaces = authz.table(
  'spaces',
  {
    id: id(),
    kind: text('kind', { enum: ['personal', 'team'] }).notNull(),
    name: text('name').notNull(),
    /** Set for personal spaces only; each user has exactly one. */
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'cascade' }),
    /** Storage quota in bytes; null means the installation default applies (CLOUD-19). */
    quotaBytes: bigint('quota_bytes', { mode: 'number' }),
    /** Where new files in this space are stored; null means the installation default (CLOUD-38). */
    storagePool: text('storage_pool').references(() => pools.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('spaces_personal_owner_unique')
      .on(t.ownerUserId)
      .where(sql`${t.kind} = 'personal'`),
    check(
      'spaces_owner_matches_kind',
      sql`(${t.kind} = 'personal') = (${t.ownerUserId} is not null)`,
    ),
  ],
);

export const spaceMembers = authz.table(
  'space_members',
  {
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    principalType: text('principal_type', { enum: ['user', 'group'] }).notNull(),
    principalId: uuid('principal_id').notNull(),
    role: text('role').$type<Role>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.spaceId, t.principalId] }),
    index('space_members_principal_idx').on(t.principalId),
    check('space_members_role_valid', roleCheck('role')),
    check('space_members_principal_type_valid', sql`${t.principalType} in ('user', 'group')`),
  ],
);

/** Resource types that can carry grants. Grants on a folder apply to its descendants. */
export const GRANT_RESOURCE_TYPES = [
  'files.node',
  'media.asset',
  'media.album',
  'documents.document',
] as const;

export const grants = authz.table(
  'grants',
  {
    id: id(),
    resourceType: text('resource_type', { enum: GRANT_RESOURCE_TYPES }).notNull(),
    resourceId: uuid('resource_id').notNull(),
    /**
     * The resource's space (CLOUD-66). Always set by the `grants_set_space`
     * trigger from the resource itself, so callers never pass it. Row-level
     * security hides grants whose space doesn't allow sharing right now.
     */
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' })
      .$defaultFn(() => sql`null`),
    /** `link` principals are public share links, resolved by the sharing module (CLOUD-21). */
    principalType: text('principal_type', { enum: ['user', 'group', 'link'] }).notNull(),
    principalId: uuid('principal_id').notNull(),
    role: text('role').$type<Role>().notNull(),
    grantedBy: uuid('granted_by'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('grants_resource_principal_unique').on(t.resourceType, t.resourceId, t.principalId),
    index('grants_principal_idx').on(t.principalId),
    index('grants_space_idx').on(t.spaceId),
    check('grants_role_valid', roleCheck('role')),
    check(
      'grants_resource_type_valid',
      sql.raw(`resource_type in (${GRANT_RESOURCE_TYPES.map((r) => `'${r}'`).join(', ')})`),
    ),
    check('grants_principal_type_valid', sql`${t.principalType} in ('user', 'group', 'link')`),
  ],
);

/**
 * Each space's own sharing switches (CLOUD-66, ADR-0046): one row per space,
 * created with it. Team spaces start with both off; owners turn them on where
 * the installation allows. Personal spaces follow the installation rules only,
 * so their switches are ignored. Readable by everyone (it holds nothing but
 * switches), so the grants policy can check it for people outside the space.
 */
export const spaceSharing = authz.table('space_sharing', {
  spaceId: uuid('space_id')
    .primaryKey()
    .references(() => spaces.id, { onDelete: 'cascade' }),
  personal: boolean('personal').notNull(),
  links: boolean('links').notNull().default(false),
  shares: boolean('shares').notNull().default(false),
  updatedAt: updatedAt(),
});
