import { withSystem, type Database } from '@keepbox/db';
import { sql } from 'drizzle-orm';
import {
  markAllSpacesForMirror,
  mirrorDirtySpaces,
  runFilesMaintenance,
  type RetentionPolicy,
} from '@keepbox/files';
import type { Logger } from '@keepbox/logger';
import type { StoragePools } from '@keepbox/files';
import { Queue, Worker } from 'bullmq';
import type { createConnection } from '@keepbox/queue';
import type { Mailer } from '@keepbox/mail';
import { dueDirectories, syncDirectory } from '@keepbox/directory';
import type { WebhookService } from '@keepbox/webhooks';
import {
  deliverNotificationEmails,
  pruneNotifications,
  type EmailOptions,
} from '@keepbox/notifications';

type Redis = ReturnType<typeof createConnection>;

const EVERY_6_HOURS = 6 * 60 * 60 * 1000;

/**
 * Scheduled housekeeping on the `maintenance` queue (ADR-0006). The schedule
 * lives in Valkey, so however many workers run, each tick executes once.
 */
export async function startMaintenance(options: {
  db: Database;
  pools: StoragePools;
  connection: Redis;
  prefix: string;
  logger: Logger;
  policy: RetentionPolicy;
  mailer: Mailer;
  email: EmailOptions;
  /** Opens sealed directory passwords. */
  appSecret: string;
  /** Plain ldap:// to a local test directory (development only). */
  allowPlain: boolean;
  webhooks: WebhookService;
}) {
  const {
    db,
    pools,
    connection,
    prefix,
    logger,
    policy,
    mailer,
    email,
    appSecret,
    allowPlain,
    webhooks,
  } = options;
  const log = logger.child({ queue: 'maintenance' });
  const queue = new Queue('maintenance', { connection, prefix });
  await queue.upsertJobScheduler(
    'files-retention',
    { every: EVERY_6_HOURS },
    { name: 'files.retention', opts: { removeOnComplete: 50, removeOnFail: 100 } },
  );

  // Readable folder pools: catch up spaces whose files changed, within seconds.
  // Everything gets a full pass at start-up and every 6 hours, so the copy heals itself.
  await markAllSpacesForMirror(db);
  await queue.upsertJobScheduler(
    'files-mirror',
    { every: 2_000 },
    { name: 'files.mirror', opts: { removeOnComplete: 10, removeOnFail: 50 } },
  );
  await queue.upsertJobScheduler(
    'files-mirror-full',
    { every: EVERY_6_HOURS },
    { name: 'files.mirror.full', opts: { removeOnComplete: 10, removeOnFail: 50 } },
  );
  // Notification emails (CLOUD-48): every minute, batched per person.
  await queue.upsertJobScheduler(
    'notifications-email',
    { every: 60_000 },
    { name: 'notifications.email', opts: { removeOnComplete: 10, removeOnFail: 50 } },
  );
  // Webhook deliveries (CLOUD-53): sent within seconds, retried with backoff.
  await queue.upsertJobScheduler(
    'webhooks-deliver',
    { every: 5_000 },
    { name: 'webhooks.deliver', opts: { removeOnComplete: 10, removeOnFail: 50 } },
  );
  // Directory sync (CLOUD-16): checks every 5 minutes which directories are due.
  await queue.upsertJobScheduler(
    'directory-sync',
    { every: 5 * 60_000 },
    { name: 'directory.sync', opts: { removeOnComplete: 10, removeOnFail: 50 } },
  );
  await queue.upsertJobScheduler(
    'notifications-prune',
    { every: EVERY_6_HOURS },
    { name: 'notifications.prune', opts: { removeOnComplete: 10, removeOnFail: 50 } },
  );

  const worker = new Worker(
    'maintenance',
    async (job) => {
      switch (job.name) {
        case 'files.retention': {
          const result = await runFilesMaintenance(db, pools, policy);
          log.info({ jobId: job.id, ...result }, 'files retention ran');
          return result;
        }
        case 'files.mirror': {
          const result = await mirrorDirtySpaces(db, pools, {
            onError: (spaceId, err) => log.error({ spaceId, err }, 'readable folder copy failed'),
            onSlow: (spaceId, ms, r) =>
              log.info(
                { spaceId, ms, linked: r.linked, removed: r.removed },
                'readable folder copy: slow pass',
              ),
          });
          if (result.linked || result.removed || result.skipped)
            log.info(result, 'readable folder copy updated');
          return result;
        }
        case 'files.mirror.full':
          await markAllSpacesForMirror(db);
          return undefined;
        case 'notifications.email': {
          const result = await deliverNotificationEmails(db, mailer, log, email);
          if (result.sent || result.skipped) log.info(result, 'notification emails');
          return result;
        }
        case 'webhooks.deliver': {
          const result = await webhooks.deliverDue(log);
          if (result.sent || result.failed) log.info(result, 'webhook deliveries');
          return result;
        }
        case 'directory.sync': {
          const done: string[] = [];
          for (const dir of await dueDirectories(db)) {
            // A failure is recorded on the directory (Admin → Sign-in) and logged; others still run.
            await syncDirectory(db, dir, appSecret, log, { allowPlain }).then(
              () => done.push(dir.name),
              () => {},
            );
          }
          return { synced: done };
        }
        case 'notifications.prune': {
          // Read notifications after 90 days; activity history after 180 (CLOUD-49).
          const activity = await withSystem(db, (tx) =>
            tx.execute(sql`delete from activity.events where at < now() - interval '180 days'`),
          );
          return {
            notifications: await pruneNotifications(db),
            oauth: await pruneOAuth(db),
            activity: activity.count,
            webhookDeliveries: await webhooks.prune(),
          };
        }
        default:
          return undefined;
      }
    },
    // A pass over a big space can take minutes: keep the lock that long.
    { connection, prefix, concurrency: 1, lockDuration: 10 * 60_000, maxStalledCount: 5 },
  );
  worker.on('failed', (job, err) => log.error({ jobId: job?.id, err }, 'maintenance job failed'));

  return {
    close: async () => {
      await worker.close();
      await queue.close();
    },
  };
}

/**
 * OAuth leftovers (CLOUD-56): codes after a day, expired refresh tokens, and self-registered apps
 * with no live connection after a week.
 */
async function pruneOAuth(db: Database): Promise<number> {
  return withSystem(db, async (tx) => {
    const codes = await tx.execute(
      sql`delete from identity.oauth_codes where created_at < now() - interval '1 day'`,
    );
    const refresh = await tx.execute(
      // Used ones stay until they expire, so a late replay still ends the grant.
      sql`delete from identity.oauth_refresh_tokens where expires_at < now()`,
    );
    const clients = await tx.execute(sql`
      delete from identity.oauth_clients c
      where c.registration = 'dynamic' and c.created_at < now() - interval '7 days'
        and not exists (select 1 from identity.oauth_grants g where g.client_id = c.id and g.revoked_at is null)`);
    return [codes, refresh, clients].reduce(
      (n, r) => n + ((r as { count?: number }).count ?? 0),
      0,
    );
  });
}
