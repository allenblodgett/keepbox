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
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { createdAt, id, updatedAt } from './_shared.ts';
import { spaces } from './authz.ts';

/**
 * `pages` schema: a wiki for each space (CLOUD-65, ADR-0045). Pages form a
 * tree; access follows the space's roles (viewers read, editors write).
 */
export const pagesSchema = pgSchema('pages');

/** A page's body: the editor's document (ProseMirror JSON). */
export type PageDoc = {
  type: 'doc';
  content?: unknown[];
  [key: string]: unknown;
};

export const EMPTY_PAGE: PageDoc = { type: 'doc', content: [] };

export const pages = pagesSchema.table(
  'pages',
  {
    id: id(),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    /** Null at the top of the space's tree. */
    parentId: uuid('parent_id').references((): AnyPgColumn => pages.id, { onDelete: 'cascade' }),
    /** Order among its siblings (smallest first). */
    position: integer('position').notNull().default(0),
    title: text('title').notNull(),
    /** An emoji shown beside the title, if any. */
    icon: text('icon'),
    content: jsonb('content').$type<PageDoc>().notNull().default(EMPTY_PAGE),
    /** The words on the page, for search. */
    contentText: text('content_text').notNull().default(''),
    /** The page a space opens on. At most one per space. */
    isHome: integer('is_home').notNull().default(0),
    /** Goes up by one on every content save; a save from an older revision is refused. */
    revision: integer('revision').notNull().default(1),
    createdBy: uuid('created_by'),
    updatedBy: uuid('updated_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    trashedAt: timestamp('trashed_at', { withTimezone: true }),
    trashedBy: uuid('trashed_by'),
    /** The page that was trashed (its subpages go with it). */
    trashRootId: uuid('trash_root_id'),
  },
  (t) => [
    index('pages_space_tree_idx').on(t.spaceId, t.parentId, t.position),
    uniqueIndex('pages_one_home_idx')
      .on(t.spaceId)
      .where(sql`${t.isHome} = 1`),
    index('pages_search_idx').using(
      'gin',
      sql`to_tsvector('simple', ${t.title} || ' ' || ${t.contentText})`,
    ),
    check('pages_title_length', sql`length(${t.title}) between 1 and 300`),
    check('pages_is_home_valid', sql`${t.isHome} in (0, 1)`),
    check('pages_not_own_parent', sql`${t.parentId} is distinct from ${t.id}`),
  ],
);

/**
 * Earlier states of a page. One person's saves within ten minutes count as
 * one version (the latest replaces it), so history shows editing sessions.
 */
export const pageVersions = pagesSchema.table(
  'versions',
  {
    id: id(),
    pageId: uuid('page_id')
      .notNull()
      .references(() => pages.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    title: text('title').notNull(),
    content: jsonb('content').$type<PageDoc>().notNull(),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('page_versions_page_idx').on(t.pageId, t.updatedAt)],
);
