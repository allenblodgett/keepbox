import { sql } from 'drizzle-orm';
import { check, index, pgSchema, text, uuid } from 'drizzle-orm/pg-core';
import { createdAt, id, updatedAt } from './_shared.ts';
import { spaces } from './authz.ts';

/**
 * `documents` schema: collaborative documents, spreadsheets and presentations
 * (CLOUD-5). Snapshots and update logs arrive with the editor engine (CLOUD-27).
 */
export const documents = pgSchema('documents');

export const docs = documents.table(
  'documents',
  {
    id: id(),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    /** The file-tree entry that represents this document, if any. */
    nodeId: uuid('node_id'),
    kind: text('kind', { enum: ['text', 'spreadsheet', 'presentation'] }).notNull(),
    title: text('title').notNull(),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('documents_space_idx').on(t.spaceId),
    check('documents_kind_valid', sql`${t.kind} in ('text', 'spreadsheet', 'presentation')`),
  ],
);
