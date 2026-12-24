import { schema, type NotificationType, type Tx } from '@keepbox/db';
import { eq, sql } from 'drizzle-orm';
import { NOTIFICATION_DEFAULTS } from './describe.ts';

export interface NewNotification {
  userId: string;
  type: NotificationType;
  actorId?: string | null;
  resource?: { type: string; id: string } | null;
  data: Record<string, unknown>;
  /** Merge into an unread notification with the same key ("3 new comments on …"). */
  groupKey?: string | null;
}

/** What one person wants for one kind of notification. */
export async function wants(
  tx: Tx,
  userId: string,
  type: NotificationType,
): Promise<{ app: boolean; email: boolean; active: boolean }> {
  const [row] = await tx
    .select({
      status: schema.users.status,
      frequency: schema.notificationPreferences.emailFrequency,
      types: schema.notificationPreferences.types,
    })
    .from(schema.users)
    .leftJoin(
      schema.notificationPreferences,
      eq(schema.notificationPreferences.userId, schema.users.id),
    )
    .where(eq(schema.users.id, userId));
  if (!row) return { app: false, email: false, active: false };
  const chosen = row.types?.[type] ?? {};
  const app = chosen.app ?? NOTIFICATION_DEFAULTS[type].app;
  const email =
    (row.frequency ?? 'immediate') !== 'off' && (chosen.email ?? NOTIFICATION_DEFAULTS[type].email);
  return { app, email, active: row.status === 'active' };
}

/**
 * Records a notification in system context (the worker's handler transaction).
 * Nothing is recorded for disabled accounts, or when the person turned this
 * kind off both in the app and by email. Turned off in the app only, it is
 * stored already read, so it can still go by email.
 */
export async function notify(
  tx: Tx,
  n: NewNotification,
): Promise<'created' | 'merged' | 'skipped'> {
  const want = await wants(tx, n.userId, n.type);
  if (!want.active || (!want.app && !want.email)) return 'skipped';
  const values = {
    userId: n.userId,
    type: n.type,
    actorId: n.actorId ?? null,
    resourceType: n.resource?.type ?? null,
    resourceId: n.resource?.id ?? null,
    data: n.data,
    groupKey: n.groupKey ?? null,
    readAt: want.app ? null : sql`now()`,
    emailState: want.email ? ('pending' as const) : ('none' as const),
  };
  if (!n.groupKey || !want.app) {
    await tx.insert(schema.notifications).values(values);
    return 'created';
  }
  const [row] = await tx
    .insert(schema.notifications)
    .values(values)
    .onConflictDoUpdate({
      target: [schema.notifications.userId, schema.notifications.groupKey],
      targetWhere: sql`${schema.notifications.readAt} is null and ${schema.notifications.groupKey} is not null`,
      set: {
        count: sql`${schema.notifications.count} + 1`,
        updatedAt: sql`now()`,
        actorId: values.actorId,
        data: values.data,
        // Something new since the last email: send again (or keep waiting).
        ...(want.email && { emailState: 'pending' as const }),
      },
    })
    .returning({ count: schema.notifications.count });
  return row && row.count > 1 ? 'merged' : 'created';
}

/** Everyone who can see a resource right now (authz.users_with_access; system context). */
export async function usersWithAccess(tx: Tx, type: string, id: string): Promise<Set<string>> {
  const rows = await tx.execute<{ id: string }>(
    sql`select authz.users_with_access(${type}, ${id}::uuid) as id`,
  );
  return new Set(rows.map((r) => r.id));
}
