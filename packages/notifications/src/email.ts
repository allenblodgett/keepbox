import { schema, withSystem, type Database } from '@keepbox/db';
import type { Logger } from '@keepbox/logger';
import { layout, type Mailer } from '@keepbox/mail';
import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import { describe, linkFor } from './describe.ts';

export interface EmailOptions {
  publicUrl: string;
  instanceName: string;
  /** "Immediately" waits this long after the latest notification, so a burst becomes one email. */
  quietMs?: number;
  /** …but never longer than this after the earliest one. */
  maxWaitMs?: number;
  now?: Date;
}

const DAY_MS = 24 * 60 * 60_000;
const MAX_ITEMS = 10;

/**
 * Sends notification emails (run every minute by the worker's scheduler).
 *
 * - Unread notifications only: anything read in the app meanwhile isn't emailed.
 * - "Immediately" batches a burst into one message; "Daily" sends one digest a day.
 * - Comment text is left out unless the person chose to include it, since
 *   email leaves the installation.
 * - Without email set up (Admin → Email) nothing is sent, and notifications
 *   older than a day stop waiting.
 */
export async function deliverNotificationEmails(
  db: Database,
  mailer: Mailer,
  log: Logger,
  options: EmailOptions,
): Promise<{ sent: number; skipped: number }> {
  const now = options.now ?? new Date();
  const quietMs = options.quietMs ?? 2 * 60_000;
  const maxWaitMs = options.maxWaitMs ?? 10 * 60_000;
  let sent = 0;
  let skipped = 0;

  const configured = (await mailer.config()) !== null;
  return withSystem(db, async (tx) => {
    // Already read, or the person turned email off since: nothing to send.
    const dropped = await tx
      .update(schema.notifications)
      .set({ emailState: 'skipped' })
      .where(
        and(
          eq(schema.notifications.emailState, 'pending'),
          sql`(${schema.notifications.readAt} is not null
            or ${schema.notifications.userId} in (
              select p.user_id from notifications.preferences p where p.email_frequency = 'off')
            or ${schema.notifications.userId} in (
              select u.id from identity.users u where u.status <> 'active')
            ${configured ? sql`` : sql`or ${schema.notifications.updatedAt} < ${new Date(now.getTime() - DAY_MS).toISOString()}::timestamptz`})`,
        ),
      )
      .returning({ id: schema.notifications.id });
    skipped += dropped.length;
    if (!configured) return { sent, skipped };

    const pending = await tx
      .select({
        n: schema.notifications,
        actorName: schema.users.displayName,
      })
      .from(schema.notifications)
      .leftJoin(schema.users, eq(schema.users.id, schema.notifications.actorId))
      .where(eq(schema.notifications.emailState, 'pending'))
      .orderBy(asc(schema.notifications.updatedAt));
    const byUser = new Map<string, typeof pending>();
    for (const row of pending) {
      const list = byUser.get(row.n.userId) ?? [];
      list.push(row);
      byUser.set(row.n.userId, list);
    }

    for (const [userId, rows] of byUser) {
      const [person] = await tx
        .select({
          email: schema.users.email,
          name: schema.users.displayName,
          frequency: schema.notificationPreferences.emailFrequency,
          includeContent: schema.notificationPreferences.emailIncludeContent,
          lastDigestAt: schema.notificationPreferences.lastDigestAt,
        })
        .from(schema.users)
        .leftJoin(
          schema.notificationPreferences,
          eq(schema.notificationPreferences.userId, schema.users.id),
        )
        .where(eq(schema.users.id, userId));
      if (!person) continue;
      const frequency = person.frequency ?? 'immediate';
      const newest = Math.max(...rows.map((r) => r.n.updatedAt.getTime()));
      const oldest = Math.min(...rows.map((r) => r.n.updatedAt.getTime()));
      const due =
        frequency === 'daily'
          ? !person.lastDigestAt || now.getTime() - person.lastDigestAt.getTime() >= DAY_MS
          : now.getTime() - newest >= quietMs || now.getTime() - oldest >= maxWaitMs;
      if (!due) continue;

      const texts = rows.map((r) =>
        describe({
          type: r.n.type,
          actorName: r.actorName,
          resourceType: r.n.resourceType,
          resourceId: r.n.resourceId,
          data: r.n.data,
          count: r.n.count,
        }),
      );
      const lines = rows.map((r, i) => {
        const ex = r.n.data.excerpt;
        return person.includeContent && typeof ex === 'string' && ex
          ? `${texts[i]!}: “${ex}”`
          : `${texts[i]!}.`;
      });
      const shown = lines.slice(0, MAX_ITEMS);
      if (lines.length > MAX_ITEMS) shown.push(`…and ${lines.length - MAX_ITEMS} more.`);
      const single = rows.length === 1 ? rows[0]! : null;
      const url = new URL(
        single
          ? linkFor({
              type: single.n.type,
              actorName: single.actorName,
              resourceType: single.n.resourceType,
              resourceId: single.n.resourceId,
              data: single.n.data,
              count: single.n.count,
            })
          : '/files?notifications=1',
        options.publicUrl,
      ).toString();
      const settings = new URL('/account/notifications', options.publicUrl).toString();
      const subject = single
        ? texts[0]!.slice(0, 150)
        : frequency === 'daily'
          ? `Your daily summary from ${options.instanceName}`
          : `${rows.length} new notifications on ${options.instanceName}`;
      const paragraphs = [`Hi ${person.name},`, ...shown];
      const footer = `You get these emails because of your notification settings: ${settings}`;
      try {
        await mailer.send({
          to: person.email,
          subject,
          text: `${paragraphs.join('\n\n')}\n\n${url}\n\n${footer}`,
          html: layout(options.instanceName, [...paragraphs, footer], {
            label: single ? 'Open' : `Open ${options.instanceName}`,
            url,
          }),
        });
      } catch (err) {
        // Left pending: the next run tries again.
        log.warn({ err, userId }, 'notification email failed; will retry');
        continue;
      }
      await tx
        .update(schema.notifications)
        .set({ emailState: 'sent', emailedAt: now })
        .where(
          and(
            inArray(
              schema.notifications.id,
              rows.map((r) => r.n.id),
            ),
            eq(schema.notifications.emailState, 'pending'),
          ),
        );
      if (frequency === 'daily') {
        await tx
          .insert(schema.notificationPreferences)
          .values({ userId, lastDigestAt: now })
          .onConflictDoUpdate({
            target: schema.notificationPreferences.userId,
            set: { lastDigestAt: now },
          });
      }
      sent += 1;
    }
    return { sent, skipped };
  });
}

/** Removes old read notifications (kept 90 days) so the table stays small. */
export async function pruneNotifications(db: Database, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - 90 * DAY_MS);
  return withSystem(db, async (tx) => {
    const rows = await tx
      .delete(schema.notifications)
      .where(
        and(
          lt(schema.notifications.updatedAt, cutoff),
          sql`${schema.notifications.readAt} is not null`,
        ),
      )
      .returning({ id: schema.notifications.id });
    return rows.length;
  });
}
