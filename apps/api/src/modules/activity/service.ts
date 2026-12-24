import { authorize } from '@keepbox/authz';
import { schema, withPrincipal, type ActivityAction, type Database } from '@keepbox/db';
import { and, desc, eq, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';

export const ACTIVITY_KINDS = {
  changes: ['created', 'updated', 'renamed', 'moved', 'trashed', 'restored', 'deleted'],
  sharing: ['shared', 'unshared', 'link_created'],
  comments: ['commented'],
} as const satisfies Record<string, readonly ActivityAction[]>;
export type ActivityKind = keyof typeof ACTIVITY_KINDS;

export interface ActivityItem {
  id: string;
  at: string;
  action: ActivityAction;
  actor:
    | { kind: 'user'; id: string; name: string; you: boolean }
    | { kind: 'link' }
    | { kind: 'system' };
  item: {
    id: string;
    kind: 'folder' | 'file' | 'page';
    name: string;
    /** Still there and visible to you (so it can be opened). */
    available: boolean;
  };
  parent: { id: string; name: string } | null;
  /** Action details: `from` (rename), `fromParentName` (move), `principalName`/`you`/`role` (share), `excerpt` (comment), `scope` (link). */
  data: Record<string, unknown>;
  count: number;
}

export interface ActivityQuery {
  /** Only this file or folder (and, for a folder, everything inside it). */
  nodeId?: string;
  who?: 'all' | 'me' | 'others';
  kind?: ActivityKind | 'all';
  /** Cursor from a previous page. */
  before?: string;
  /** Include page events (kind `page`); clients that only know files leave it out. */
  pages?: boolean;
  limit?: number;
}

const MENTION = /@\{([0-9a-f-]{36})\}/gi;

/**
 * The activity feed (CLOUD-49). Row-level security decides which events a
 * person sees (their spaces, or what's shared with them), so the queries here
 * only filter and page.
 */
export class ActivityService {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async list(
    userId: string,
    q: ActivityQuery = {},
  ): Promise<{ items: ActivityItem[]; nextCursor: string | null }> {
    const limit = Math.min(q.limit ?? 50, 200);
    return withPrincipal(this.#db, userId, async (tx) => {
      if (q.nodeId) await authorize(tx, 'view', { type: 'files.node', id: q.nodeId });
      const e = schema.activityEvents;
      const where: (SQL | undefined)[] = [];
      if (q.nodeId) where.push(sql`${e.path} @> array[${q.nodeId}::uuid]`);
      if (!q.pages) where.push(ne(e.kind, 'page'));
      if (q.who === 'me') where.push(eq(e.actorId, userId));
      if (q.who === 'others') where.push(or(ne(e.actorId, userId), isNull(e.actorId)));
      if (q.kind && q.kind !== 'all') where.push(inArray(e.action, [...ACTIVITY_KINDS[q.kind]]));
      const [beforeAt, beforeId] = q.before?.split('|') ?? [];
      if (beforeAt && beforeId) {
        where.push(
          or(lt(e.at, new Date(beforeAt)), and(eq(e.at, new Date(beforeAt)), lt(e.id, beforeId))),
        );
      }
      const node = schema.nodes;
      const rows = await tx
        .select({
          e,
          actorName: schema.users.displayName,
          // The item as it is now, if this person can still see it.
          currentId: sql<string | null>`coalesce(${node.id}, ${schema.pages.id})`,
          currentTrashed: sql<Date | null>`coalesce(${node.trashedAt}, ${schema.pages.trashedAt})`,
        })
        .from(e)
        .leftJoin(schema.users, eq(schema.users.id, e.actorId))
        .leftJoin(node, and(eq(node.id, e.nodeId), ne(e.kind, 'page')))
        .leftJoin(schema.pages, and(eq(schema.pages.id, e.nodeId), eq(e.kind, 'page')))
        .where(and(...where))
        .orderBy(desc(e.at), desc(e.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);

      // Mentions in comment excerpts read as names.
      const mentioned = new Set<string>();
      for (const r of page) {
        const ex = r.e.data.excerpt;
        if (typeof ex === 'string') for (const m of ex.matchAll(MENTION)) mentioned.add(m[1]!);
      }
      const names = new Map(
        mentioned.size
          ? (
              await tx
                .select({ id: schema.users.id, name: schema.users.displayName })
                .from(schema.users)
                .where(inArray(schema.users.id, [...mentioned]))
            ).map((u) => [u.id, u.name])
          : [],
      );

      const last = page.at(-1);
      return {
        items: page.map(({ e: ev, actorName, currentId, currentTrashed }) => {
          const data: Record<string, unknown> = { ...ev.data };
          if (typeof data.excerpt === 'string') {
            const text = data.excerpt
              .replace(MENTION, (_t, id: string) => `@${names.get(id.toLowerCase()) ?? 'someone'}`)
              .replace(/\s+/g, ' ')
              .trim();
            data.excerpt = text.length > 160 ? `${text.slice(0, 159)}…` : text;
          }
          if (data.principalId !== undefined) data.you = data.principalId === userId;
          delete data.principalId;
          delete data.commentId;
          return {
            id: ev.id,
            at: ev.at.toISOString(),
            action: ev.action,
            actor:
              ev.actorKind === 'user' && ev.actorId
                ? {
                    kind: 'user' as const,
                    id: ev.actorId,
                    name: actorName ?? 'Someone',
                    you: ev.actorId === userId,
                  }
                : { kind: ev.actorKind === 'link' ? ('link' as const) : ('system' as const) },
            item: {
              id: ev.nodeId,
              kind: ev.kind,
              name: ev.name,
              available: currentId !== null && currentTrashed === null,
            },
            parent: ev.parentId ? { id: ev.parentId, name: ev.parentName ?? '' } : null,
            data,
            count: ev.count,
          };
        }),
        nextCursor: rows.length > limit && last ? `${last.e.at.toISOString()}|${last.e.id}` : null,
      };
    });
  }
}
