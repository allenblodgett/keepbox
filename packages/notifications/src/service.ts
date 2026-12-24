import {
  NOTIFICATION_TYPES,
  schema,
  withPrincipal,
  type Database,
  type EmailFrequency,
  type NotificationType,
} from '@keepbox/db';
import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { describe, linkFor, NOTIFICATION_DEFAULTS } from './describe.ts';

export interface NotificationDto {
  id: string;
  type: NotificationType;
  text: string;
  /** A comment's opening words, when it's about a comment. */
  excerpt: string | null;
  link: string;
  actor: { id: string; name: string } | null;
  count: number;
  createdAt: string;
  updatedAt: string;
  read: boolean;
}

export interface Preferences {
  emailFrequency: EmailFrequency;
  emailIncludeContent: boolean;
  types: Record<NotificationType, { app: boolean; email: boolean }>;
}

/** The bell, read state and settings, always as the signed-in person (row-level security). */
export class NotificationsService {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async list(
    userId: string,
    options: { before?: string; limit?: number; unreadOnly?: boolean } = {},
  ): Promise<{ items: NotificationDto[]; unread: number; nextCursor: string | null }> {
    const limit = Math.min(options.limit ?? 30, 100);
    return withPrincipal(this.#db, userId, async (tx) => {
      const n = schema.notifications;
      // Cursor: "<updatedAt ISO>|<id>", newest first.
      const [beforeAt, beforeId] = options.before?.split('|') ?? [];
      const rows = await tx
        .select({ n, actorName: schema.users.displayName })
        .from(n)
        .leftJoin(schema.users, eq(schema.users.id, n.actorId))
        .where(
          and(
            eq(n.userId, userId),
            options.unreadOnly ? isNull(n.readAt) : undefined,
            beforeAt && beforeId
              ? or(
                  lt(n.updatedAt, new Date(beforeAt)),
                  and(eq(n.updatedAt, new Date(beforeAt)), lt(n.id, beforeId)),
                )
              : undefined,
          ),
        )
        .orderBy(desc(n.updatedAt), desc(n.id))
        .limit(limit + 1);
      const [count] = await tx
        .select({ unread: sql<number>`count(*)::int` })
        .from(n)
        .where(and(eq(n.userId, userId), isNull(n.readAt)));
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map(({ n: row, actorName }) => {
          const d = {
            type: row.type,
            actorName,
            resourceType: row.resourceType,
            resourceId: row.resourceId,
            data: row.data,
            count: row.count,
          };
          return {
            id: row.id,
            type: row.type,
            text: describe(d),
            excerpt: typeof row.data.excerpt === 'string' ? row.data.excerpt : null,
            link: linkFor(d),
            actor: row.actorId ? { id: row.actorId, name: actorName ?? 'Someone' } : null,
            count: row.count,
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
            read: row.readAt !== null,
          };
        }),
        unread: count?.unread ?? 0,
        nextCursor:
          rows.length > limit && last ? `${last.n.updatedAt.toISOString()}|${last.n.id}` : null,
      };
    });
  }

  /** Marks some (or, without ids, all) notifications read. Returns how many changed. */
  async markRead(userId: string, ids?: string[]): Promise<number> {
    return withPrincipal(this.#db, userId, async (tx) => {
      const rows = await tx
        .update(schema.notifications)
        .set({ readAt: sql`now()` })
        .where(
          and(
            eq(schema.notifications.userId, userId),
            isNull(schema.notifications.readAt),
            ids ? inArray(schema.notifications.id, ids) : undefined,
          ),
        )
        .returning({ id: schema.notifications.id });
      return rows.length;
    });
  }

  async dismiss(userId: string, id: string): Promise<boolean> {
    return withPrincipal(this.#db, userId, async (tx) => {
      const rows = await tx
        .delete(schema.notifications)
        .where(and(eq(schema.notifications.userId, userId), eq(schema.notifications.id, id)))
        .returning({ id: schema.notifications.id });
      return rows.length > 0;
    });
  }

  async preferences(userId: string): Promise<Preferences> {
    return withPrincipal(this.#db, userId, async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.notificationPreferences)
        .where(eq(schema.notificationPreferences.userId, userId));
      return {
        emailFrequency: row?.emailFrequency ?? 'immediate',
        emailIncludeContent: row?.emailIncludeContent ?? false,
        types: Object.fromEntries(
          NOTIFICATION_TYPES.map((t) => [
            t,
            {
              app: row?.types[t]?.app ?? NOTIFICATION_DEFAULTS[t].app,
              email: row?.types[t]?.email ?? NOTIFICATION_DEFAULTS[t].email,
            },
          ]),
        ) as Preferences['types'],
      };
    });
  }

  async setPreferences(userId: string, prefs: Preferences): Promise<Preferences> {
    // Only differences from the defaults are stored, so better defaults reach everyone later.
    const types: Partial<Record<NotificationType, { app?: boolean; email?: boolean }>> = {};
    for (const t of NOTIFICATION_TYPES) {
      const chosen = prefs.types[t];
      const diff: { app?: boolean; email?: boolean } = {};
      if (chosen.app !== NOTIFICATION_DEFAULTS[t].app) diff.app = chosen.app;
      if (chosen.email !== NOTIFICATION_DEFAULTS[t].email) diff.email = chosen.email;
      if (Object.keys(diff).length) types[t] = diff;
    }
    await withPrincipal(this.#db, userId, (tx) =>
      tx
        .insert(schema.notificationPreferences)
        .values({
          userId,
          emailFrequency: prefs.emailFrequency,
          emailIncludeContent: prefs.emailIncludeContent,
          types,
        })
        .onConflictDoUpdate({
          target: schema.notificationPreferences.userId,
          set: {
            emailFrequency: prefs.emailFrequency,
            emailIncludeContent: prefs.emailIncludeContent,
            types,
          },
        }),
    );
    return this.preferences(userId);
  }
}
