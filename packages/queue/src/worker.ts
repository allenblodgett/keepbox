import { schema, withSystem, type Database, type Tx } from '@keepbox/db';
import { and, eq } from 'drizzle-orm';
import type { Logger } from '@keepbox/logger';
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import type { EventEnvelope, EventType } from './events.ts';
import { eventCatalog } from './events.ts';
import type { QueueName } from './queues.ts';

export interface PrepareContext<T extends EventType> {
  event: EventEnvelope<T>;
  log: Logger;
  /** 1 for the first try. */
  attempt: number;
}

export interface HandlerContext<T extends EventType, P = undefined> extends PrepareContext<T> {
  /** A system-context transaction (ADR-0013). Effects and the idempotency claim commit together. */
  tx: Tx;
  /** What `prepare` returned (undefined without one). */
  prepared: P;
}

export interface EventHandler<T extends EventType = EventType, P = undefined> {
  /** Stable name, recorded in the idempotency ledger. Renaming it re-runs old events. */
  name: string;
  event: T;
  /**
   * Optional slow, side-effect-free work done before the transaction opens
   * (reading files, running ExifTool, rendering thumbnails), so no database
   * transaction stays open while it runs. Skipped for events already
   * processed. If it throws, the job is retried like any failure.
   */
  prepare?: (ctx: PrepareContext<T>) => Promise<P>;
  handle: (ctx: HandlerContext<T, P>) => Promise<void>;
}

export function defineHandler<T extends EventType, P = undefined>(
  handler: EventHandler<T, P>,
): EventHandler<T, P> {
  return handler;
}

/** A handler for any one event type. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each handler picks its own prepared type
export type AnyEventHandler = { [T in EventType]: EventHandler<T, any> }[EventType];

export type JobOutcome = 'processed' | 'duplicate' | 'ignored';

export interface StartWorkerOptions {
  db: Database;
  connection: Redis;
  prefix: string;
  queue: QueueName;
  handlers: readonly AnyEventHandler[];
  logger: Logger;
  concurrency?: number;
  /**
   * How long a job's lock lasts between renewals. Long-running work (video
   * transcodes) gets minutes, so a busy process missing a renewal or two
   * doesn't hand a job that's still running to someone else.
   */
  lockDurationMs?: number;
}

/**
 * Jobs interrupted by a restart come back as "stalled"; that shouldn't use up
 * the job (BullMQ's default is to fail it after one stall).
 */
const MAX_STALLED = 5;

/**
 * Consumes one queue. Each job runs its handler inside a transaction that first
 * claims `(eventId, handler)` in `events.processed`:
 *
 * - A redelivered event finds the claim and is skipped (`duplicate`).
 * - A failed attempt rolls back both the claim and the effects, so the retry
 *   starts clean.
 *
 * Retries use the queue's exponential backoff. Every failure is logged with its
 * attempt number. When the last attempt fails, the job is recorded in
 * `events.dead_letters`.
 */
export function startWorker(options: StartWorkerOptions): Worker<EventEnvelope, JobOutcome> {
  const {
    db,
    connection,
    prefix,
    queue,
    handlers,
    logger,
    concurrency = 4,
    lockDurationMs = 60_000,
  } = options;
  const byEvent = new Map<string, EventHandler<EventType, unknown>>(
    handlers.map((h) => [h.event, h as unknown as EventHandler<EventType, unknown>]),
  );
  const log = logger.child({ queue });

  const worker = new Worker<EventEnvelope, JobOutcome>(
    queue,
    async (job: Job<EventEnvelope, JobOutcome>) => {
      const event = job.data;
      const attempt = job.attemptsMade + 1;
      const jobLog = log.child({
        jobId: job.id,
        eventId: event.eventId,
        type: event.type,
        attempt,
      });
      const handler = byEvent.get(event.type);
      if (!handler) {
        jobLog.warn('no handler for event type; ignoring');
        return 'ignored';
      }
      const parsed = eventCatalog[event.type].safeParse(event.payload);
      if (!parsed.success) {
        // Retrying can't fix a malformed payload: dead-letter it immediately.
        throw new UnrecoverableError(`invalid payload: ${parsed.error.message}`);
      }

      const typed = { ...event, payload: parsed.data } as EventEnvelope;
      let prepared: unknown;
      if (handler.prepare) {
        // Cheap early exit for redeliveries before doing any slow work.
        const [done] = await withSystem(db, (tx) =>
          tx
            .select({ eventId: schema.processed.eventId })
            .from(schema.processed)
            .where(
              and(
                eq(schema.processed.eventId, event.eventId),
                eq(schema.processed.handler, handler.name),
              ),
            ),
        );
        if (done) {
          jobLog.info({ handler: handler.name }, 'event already processed; skipping duplicate');
          return 'duplicate';
        }
        prepared = await handler.prepare({ event: typed, log: jobLog, attempt });
      }

      return withSystem(db, async (tx) => {
        const claimed = await tx
          .insert(schema.processed)
          .values({ eventId: event.eventId, handler: handler.name })
          .onConflictDoNothing()
          .returning({ eventId: schema.processed.eventId });
        if (claimed.length === 0) {
          jobLog.info({ handler: handler.name }, 'event already processed; skipping duplicate');
          return 'duplicate';
        }
        await handler.handle({ tx, event: typed, log: jobLog, attempt, prepared });
        jobLog.info({ handler: handler.name }, 'event processed');
        return 'processed';
      });
    },
    {
      connection,
      prefix,
      concurrency,
      autorun: true,
      lockDuration: lockDurationMs,
      maxStalledCount: MAX_STALLED,
    },
  );

  worker.on('failed', (job, err) => {
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? 1;
    const exhausted =
      job.attemptsMade >= maxAttempts ||
      err instanceof UnrecoverableError ||
      err.name === 'UnrecoverableError';
    const fields = {
      jobId: job.id,
      eventId: job.data.eventId,
      type: job.data.type,
      attempt: job.attemptsMade,
      maxAttempts,
      err,
    };
    if (!exhausted) {
      log.warn(fields, 'job attempt failed; will retry');
      return;
    }
    log.error(fields, 'job failed permanently; dead-lettering');
    void withSystem(db, (tx) =>
      tx.insert(schema.deadLetters).values({
        eventId: job.data.eventId,
        queue,
        handler: byEvent.get(job.data.type)?.name ?? '(none)',
        payload: job.data,
        error: err.stack ?? err.message,
        attempts: job.attemptsMade,
      }),
    ).catch((dlErr: unknown) =>
      log.error({ err: dlErr, eventId: job.data.eventId }, 'could not record dead letter'),
    );
  });

  worker.on('error', (err) => log.error({ err }, 'worker error'));
  return worker;
}
