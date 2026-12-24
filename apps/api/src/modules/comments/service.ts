import { authorize, effectiveRole, forbidden, invalid, notFound, roleAllows } from '@keepbox/authz';
import {
  elevated,
  schema,
  withPrincipal,
  type CommentableType,
  type Database,
  type Role,
  type Tx,
} from '@keepbox/db';
import { publishEvent } from '@keepbox/queue';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';

export interface CommentTarget {
  type: CommentableType;
  id: string;
}

export interface CommentDto {
  id: string;
  author: { id: string; name: string } | null;
  /** Plain text; `@{<user id>}` marks a mention (see `people`). */
  body: string;
  createdAt: string;
  editedAt: string | null;
  canEdit: boolean;
  canDelete: boolean;
}

export interface Thread {
  comments: CommentDto[];
  /** Names for every person mentioned in the thread. */
  people: Record<string, string>;
  canComment: boolean;
  /** When the caller last read this thread (null: never). */
  readAt: string | null;
}

export const MAX_COMMENT_LENGTH = 10_000;
const MENTION = /@\{([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}/gi;

/** The IDs mentioned in a comment body, in order, without repeats. */
export function mentionedIds(body: string): string[] {
  return [...new Set([...body.matchAll(MENTION)].map((m) => m[1]!.toLowerCase()))];
}

type CommentRow = typeof schema.comments.$inferSelect;

/**
 * Comments and @mentions on files, folders, photos and albums (CLOUD-47).
 * Row-level security enforces who may read, write and delete (migration
 * 0028); the service checks first so callers get clear errors.
 */
export class CommentsService {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async thread(userId: string, target: CommentTarget): Promise<Thread> {
    return withPrincipal(this.#db, userId, async (tx) => {
      const role = await authorize(tx, 'view', target);
      const rows = await tx
        .select({ comment: schema.comments, authorName: schema.users.displayName })
        .from(schema.comments)
        .leftJoin(schema.users, eq(schema.users.id, schema.comments.authorId))
        .where(
          and(
            eq(schema.comments.resourceType, target.type),
            eq(schema.comments.resourceId, target.id),
          ),
        )
        .orderBy(asc(schema.comments.createdAt), asc(schema.comments.id));
      const [read] = await tx
        .select({ readAt: schema.commentReads.readAt })
        .from(schema.commentReads)
        .where(
          and(
            eq(schema.commentReads.userId, userId),
            eq(schema.commentReads.resourceType, target.type),
            eq(schema.commentReads.resourceId, target.id),
          ),
        );
      return {
        comments: rows.map((r) => dto(r.comment, r.authorName, userId, role)),
        people: await names(
          tx,
          rows.flatMap((r) => r.comment.mentions),
        ),
        canComment: roleAllows(role, 'comment'),
        readAt: read?.readAt.toISOString() ?? null,
      };
    });
  }

  async create(
    userId: string,
    target: CommentTarget,
    text: string,
  ): Promise<{ comment: CommentDto; people: Record<string, string> }> {
    return withPrincipal(this.#db, userId, async (tx) => {
      const role = await authorize(tx, 'comment', target);
      const { body, mentions } = await this.#prepare(tx, target, text);
      const [row] = await tx
        .insert(schema.comments)
        .values({
          resourceType: target.type,
          resourceId: target.id,
          authorId: userId,
          body,
          mentions,
        })
        .returning();
      await this.#markRead(tx, userId, target);
      await publishEvent(
        tx,
        'comments.comment.posted@v1',
        {
          commentId: row!.id,
          resourceType: target.type,
          resourceId: target.id,
          authorId: userId,
          mentions: mentions.filter((id) => id !== userId),
          edited: false,
        },
        { actorId: userId },
      );
      const me = (await names(tx, [userId]))[userId] ?? null;
      return { comment: dto(row!, me, userId, role), people: await names(tx, mentions) };
    });
  }

  async update(
    userId: string,
    commentId: string,
    text: string,
  ): Promise<{ comment: CommentDto; people: Record<string, string> }> {
    return withPrincipal(this.#db, userId, async (tx) => {
      const existing = await this.#find(tx, commentId);
      const target = { type: existing.resourceType, id: existing.resourceId };
      if (existing.authorId !== userId) throw forbidden('You can only edit your own comments');
      const role = await authorize(tx, 'comment', target);
      const { body, mentions } = await this.#prepare(tx, target, text);
      const [row] = await tx
        .update(schema.comments)
        .set({ body, mentions, editedAt: sql`now()` })
        .where(eq(schema.comments.id, commentId))
        .returning();
      const added = mentions.filter((id) => !existing.mentions.includes(id) && id !== userId);
      if (added.length > 0) {
        await publishEvent(
          tx,
          'comments.comment.posted@v1',
          {
            commentId,
            resourceType: target.type,
            resourceId: target.id,
            authorId: userId,
            mentions: added,
            edited: true,
          },
          { actorId: userId },
        );
      }
      const me = (await names(tx, [userId]))[userId] ?? null;
      return { comment: dto(row!, me, userId, role), people: await names(tx, mentions) };
    });
  }

  async remove(userId: string, commentId: string): Promise<void> {
    await withPrincipal(this.#db, userId, async (tx) => {
      const existing = await this.#find(tx, commentId);
      const role = await effectiveRole(tx, {
        type: existing.resourceType,
        id: existing.resourceId,
      });
      if (existing.authorId !== userId && role !== 'owner')
        throw forbidden('Only the author or the owner can delete a comment');
      await tx.delete(schema.comments).where(eq(schema.comments.id, commentId));
    });
  }

  async markRead(userId: string, target: CommentTarget): Promise<void> {
    await withPrincipal(this.#db, userId, async (tx) => {
      await authorize(tx, 'view', target);
      await this.#markRead(tx, userId, target);
    });
  }

  /** Comment counts for items the caller can see; items without comments are left out. */
  async counts(
    userId: string,
    type: CommentableType,
    ids: string[],
  ): Promise<Record<string, { total: number; unread: number }>> {
    if (ids.length === 0) return {};
    return withPrincipal(this.#db, userId, async (tx) => {
      const rows = await tx
        .select({
          id: schema.comments.resourceId,
          total: sql<number>`count(*)::int`,
          unread: sql<number>`(count(*) filter (
            where ${schema.comments.authorId} is distinct from ${userId}::uuid
              and ${schema.comments.createdAt} > coalesce(${schema.commentReads.readAt}, '-infinity')))::int`,
        })
        .from(schema.comments)
        .leftJoin(
          schema.commentReads,
          and(
            eq(schema.commentReads.userId, userId),
            eq(schema.commentReads.resourceType, schema.comments.resourceType),
            eq(schema.commentReads.resourceId, schema.comments.resourceId),
          ),
        )
        .where(
          and(eq(schema.comments.resourceType, type), inArray(schema.comments.resourceId, ids)),
        )
        .groupBy(schema.comments.resourceId);
      return Object.fromEntries(rows.map((r) => [r.id, { total: r.total, unread: r.unread }]));
    });
  }

  /** People who can see the item, for @mention suggestions (never the caller). */
  async mentionable(
    userId: string,
    target: CommentTarget,
    query: string,
  ): Promise<{ id: string; displayName: string; email: string }[]> {
    return withPrincipal(this.#db, userId, async (tx) => {
      await authorize(tx, 'view', target);
      const pattern = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      return elevated(tx, () =>
        tx
          .select({
            id: schema.users.id,
            displayName: schema.users.displayName,
            email: schema.users.email,
          })
          .from(schema.users)
          .where(
            sql`${schema.users.id} in (select authz.users_with_access(${target.type}, ${target.id}::uuid))
              and ${schema.users.id} <> ${userId}::uuid
              and (${schema.users.displayName} ilike ${pattern} or ${schema.users.email} ilike ${pattern})`,
          )
          .orderBy(asc(schema.users.displayName))
          .limit(8),
      );
    });
  }

  async #find(tx: Tx, commentId: string): Promise<CommentRow> {
    const [row] = await tx.select().from(schema.comments).where(eq(schema.comments.id, commentId));
    if (!row) throw notFound();
    return row;
  }

  /**
   * Trims the text and keeps mentions only of people who can see the item.
   * Anyone else is written as their plain name, so a comment never tells
   * someone about an item, or names a person, they couldn't otherwise see.
   */
  async #prepare(tx: Tx, target: CommentTarget, text: string) {
    let body = text.trim();
    if (body.length === 0) throw invalid('Write something first');
    if (body.length > MAX_COMMENT_LENGTH)
      throw invalid(
        `Comments can be at most ${MAX_COMMENT_LENGTH.toLocaleString('en')} characters`,
      );
    const ids = mentionedIds(body);
    if (ids.length === 0) return { body, mentions: [] };
    const { allowed, known } = await elevated(tx, async () => {
      const access = await tx.execute<{ id: string }>(
        sql`select authz.users_with_access(${target.type}, ${target.id}::uuid) as id`,
      );
      const people = await tx
        .select({ id: schema.users.id, name: schema.users.displayName })
        .from(schema.users)
        .where(inArray(schema.users.id, ids));
      return {
        allowed: new Set(access.map((r) => r.id)),
        known: new Map(people.map((p) => [p.id, p.name])),
      };
    });
    body = body.replace(MENTION, (_token, id: string) => {
      const lower = id.toLowerCase();
      if (allowed.has(lower)) return `@{${lower}}`;
      // Unknown IDs are dropped; people without access become plain text.
      return known.has(lower) ? `@${known.get(lower)!}` : '';
    });
    body = body.trim();
    if (body.length === 0) throw invalid('Write something first');
    return { body, mentions: ids.filter((id) => allowed.has(id)) };
  }

  async #markRead(tx: Tx, userId: string, target: CommentTarget) {
    await tx
      .insert(schema.commentReads)
      .values({ userId, resourceType: target.type, resourceId: target.id })
      .onConflictDoUpdate({
        target: [
          schema.commentReads.userId,
          schema.commentReads.resourceType,
          schema.commentReads.resourceId,
        ],
        set: { readAt: sql`now()` },
      });
  }
}

function dto(row: CommentRow, authorName: string | null, userId: string, role: Role): CommentDto {
  const mine = row.authorId === userId;
  return {
    id: row.id,
    author: row.authorId ? { id: row.authorId, name: authorName ?? 'Someone' } : null,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
    editedAt: row.editedAt?.toISOString() ?? null,
    canEdit: mine && roleAllows(role, 'comment'),
    canDelete: mine || role === 'owner',
  };
}

/** Display names, by ID. People can see each other's names (as in the share dialog). */
async function names(tx: Tx, ids: string[]): Promise<Record<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return {};
  const rows = await tx
    .select({ id: schema.users.id, name: schema.users.displayName })
    .from(schema.users)
    .where(inArray(schema.users.id, unique));
  return Object.fromEntries(rows.map((r) => [r.id, r.name]));
}
