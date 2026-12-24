import { Queue, type DefaultJobOptions } from 'bullmq';
import { Redis } from 'ioredis';
import type { EventEnvelope, EventType } from './events.ts';

/** Queues split by workload so workers can scale per queue (ADR-0006). */
export const QUEUE_NAMES = [
  'ingest',
  'media',
  'previews',
  /** Files thumbnails made ahead of time (many small jobs; never behind a video render). */
  'thumbnails',
  'faces',
  /** Streamable copies of videos: minutes each, one at a time. */
  'videos',
  'notifications',
  'webhooks',
  'maintenance',
] as const;
export type QueueName = (typeof QUEUE_NAMES)[number];

/** Which queues receive each event type. An event with no routes is simply marked published. */
export const routes: Record<EventType, readonly QueueName[]> = {
  // Photos is standalone (CLOUD-4): Files uploads no longer feed the library.
  // Notifications check the space's quota after each upload (CLOUD-48); the
  // worker makes the file's thumbnail ahead of time.
  'files.version.created@v1': ['notifications', 'thumbnails'],
  'media.asset.created@v1': ['media', 'notifications', 'webhooks'],
  'activity.recorded@v1': ['webhooks'],
  // Unpacking archives: long-running, so on its own queue.
  'files.extract.requested@v1': ['ingest'],
  'media.metadata.refresh@v1': ['media'],
  // Rendering is slow (video), so it has its own queue and never delays metadata.
  'media.derivatives.requested@v1': ['previews'],
  'media.video.requested@v1': ['videos'],
  'media.fingerprint.requested@v1': ['previews'],
  'media.fingerprints.scan@v1': ['previews'],
  // Face work has its own single-file queue: CPU-bound, never in the way of previews.
  'media.faces.requested@v1': ['faces'],
  'media.people.regroup@v1': ['faces'],
  'media.faces.scan@v1': ['faces'],
  // Consumed by the realtime and preview services once they exist (CLOUD-6, CLOUD-24).
  'authz.access.changed@v1': [],
  'authz.group.membership.changed@v1': [],
  'comments.comment.posted@v1': ['notifications'],
  'authz.access.granted@v1': ['notifications'],
  'sharing.link.uploaded@v1': ['notifications'],
  'admin.office.health@v1': ['notifications'],
};

export interface RetryPolicy {
  attempts: number;
  /** First retry delay; doubles on each further attempt. */
  backoffMs: number;
}

export const defaultRetryPolicy: Record<QueueName, RetryPolicy> = {
  ingest: { attempts: 5, backoffMs: 2_000 },
  media: { attempts: 5, backoffMs: 5_000 },
  previews: { attempts: 4, backoffMs: 15_000 },
  thumbnails: { attempts: 2, backoffMs: 30_000 },
  faces: { attempts: 4, backoffMs: 15_000 },
  videos: { attempts: 3, backoffMs: 60_000 },
  notifications: { attempts: 8, backoffMs: 5_000 },
  webhooks: { attempts: 10, backoffMs: 10_000 },
  maintenance: { attempts: 3, backoffMs: 60_000 },
};

export function jobOptions(policy: RetryPolicy): DefaultJobOptions {
  return {
    attempts: policy.attempts,
    backoff: { type: 'exponential', delay: policy.backoffMs },
    // Completed jobs stay a day, so a re-relayed event with the same job ID is
    // recognised as a duplicate. Failed jobs stay until the dead letter is handled.
    removeOnComplete: { age: 24 * 60 * 60 },
    removeOnFail: { age: 7 * 24 * 60 * 60 },
  };
}

export interface QueueConnectionOptions {
  /** redis:// or rediss:// URL of the Valkey server. */
  url: string;
  /** Key prefix, so several installations or test runs can share one Valkey. */
  prefix: string;
}

/** BullMQ requires `maxRetriesPerRequest: null` on connections used by workers. */
export function createConnection(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}

export type Queues = Map<QueueName, Queue<EventEnvelope>>;

export function createQueues(
  connection: Redis,
  prefix: string,
  retry: Partial<Record<QueueName, RetryPolicy>> = {},
): Queues {
  return new Map(
    QUEUE_NAMES.map((name) => [
      name,
      new Queue<EventEnvelope>(name, {
        connection,
        prefix,
        defaultJobOptions: jobOptions(retry[name] ?? defaultRetryPolicy[name]),
      }),
    ]),
  );
}

export async function closeQueues(queues: Queues): Promise<void> {
  await Promise.all([...queues.values()].map((q) => q.close()));
}

/** Job counts per queue, for health/metrics endpoints and the admin UI. */
export async function queueStats(queues: Queues) {
  const entries = await Promise.all(
    [...queues].map(
      async ([name, q]) =>
        [
          name,
          await q.getJobCounts('waiting', 'active', 'delayed', 'completed', 'failed'),
        ] as const,
    ),
  );
  return Object.fromEntries(entries);
}
