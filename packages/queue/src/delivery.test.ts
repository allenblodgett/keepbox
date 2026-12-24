import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { createDb, schema, withSystem, type DbHandle } from '@keepbox/db';
import type { Job, Worker } from 'bullmq';
import { and, eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  closeQueues,
  createConnection,
  createQueues,
  defineHandler,
  pendingDeadLetters,
  publishEvent,
  relayOutboxBatch,
  routes,
  replayDeadLetter,
  startWorker,
  type EventEnvelope,
  type JobOutcome,
  type Queues,
} from './index.ts';

/**
 * These tests are about delivery mechanics, not which app consumes what, so
 * they route their sample event to the ingest queue themselves.
 */
const TEST_ROUTES = { ...routes, 'files.version.created@v1': ['ingest'] as const };

let handle: DbHandle;
let connection: ReturnType<typeof createConnection>;
let queues: Queues;
let prefix: string;
const workers: Worker[] = [];

/** Captured structured logs, so tests can assert that retries are observable. */
const logLines: Record<string, unknown>[] = [];
const logger = pino(
  { level: 'info', base: { service: 'queue-test' } },
  new Writable({
    write(chunk: Buffer, _enc, done) {
      logLines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      done();
    },
  }),
);

beforeAll(() => {
  handle = createDb(inject('databaseUrl'), { max: 8 });
  connection = createConnection(inject('valkeyUrl'));
  prefix = `cloud-test-${randomUUID().slice(0, 8)}`;
  // Fast retries so the suite stays quick: 3 attempts, 20ms then 40ms backoff.
  queues = createQueues(connection, prefix, { ingest: { attempts: 3, backoffMs: 20 } });
});

afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.close()));
  const ingest = queues.get('ingest')!;
  await ingest.obliterate({ force: true });
  // Earlier tests' events must not leak into the next relay run.
  await withSystem(handle.db, (tx) =>
    tx
      .update(schema.outbox)
      .set({ publishedAt: sql`now()` })
      .where(sql`published_at is null`),
  );
  logLines.length = 0;
});

afterAll(async () => {
  await closeQueues(queues);
  connection.disconnect();
  await handle.close();
});

const versionEvent = () => ({
  versionId: randomUUID(),
  nodeId: randomUUID(),
  spaceId: randomUUID(),
  mimeType: 'image/jpeg',
});

/** Publishes in a committed system transaction and returns the event ID. */
const publish = (payload = versionEvent()) =>
  withSystem(handle.db, (tx) => publishEvent(tx, 'files.version.created@v1', payload));

const drain = async () => {
  let total = 0;
  for (;;) {
    const n = await relayOutboxBatch(handle.db, queues, { routes: TEST_ROUTES });
    if (n === 0) return total;
    total += n;
  }
};

const ingestJobCount = async () => {
  const c = await queues
    .get('ingest')!
    .getJobCounts('waiting', 'delayed', 'active', 'completed', 'failed');
  return Object.values(c).reduce((a, b) => a + b, 0);
};

async function waitFor<T>(
  fn: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * The sample handler's effect: it records a follow-up event in the outbox. That
 * makes "how many times did the effect really happen?" easy to count.
 */
const effectCount = (sourceEventId: string) =>
  withSystem(handle.db, async (tx) => {
    const rows = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.outbox)
      .where(
        and(
          eq(schema.outbox.type, 'media.asset.created@v1'),
          sql`${schema.outbox.payload}->>'assetId' = ${sourceEventId}`,
        ),
      );
    return rows[0]?.n ?? 0;
  });

function sampleHandler(behaviour: { failTimes?: number; alwaysFail?: () => boolean } = {}) {
  const calls: number[] = [];
  const handler = defineHandler({
    name: 'test.sample-ingest',
    event: 'files.version.created@v1',
    async handle({ tx, event, attempt }) {
      calls.push(attempt);
      // The effect happens before the failure, which proves a failed attempt rolls it back.
      await publishEvent(tx, 'media.asset.created@v1', {
        assetId: event.eventId,
        spaceId: event.payload.spaceId,
        sourceVersionId: event.payload.versionId,
      });
      if (behaviour.alwaysFail?.() || attempt <= (behaviour.failTimes ?? 0)) {
        throw new Error(`simulated transient failure on attempt ${attempt}`);
      }
    },
  });
  return { handler, calls };
}

function runWorker(handler: ReturnType<typeof sampleHandler>['handler']) {
  const worker = startWorker({
    db: handle.db,
    connection,
    prefix,
    queue: 'ingest',
    handlers: [handler],
    logger,
  });
  workers.push(worker);
  const outcomes = new Map<string, JobOutcome>();
  worker.on('completed', (job: Job<EventEnvelope, JobOutcome>, result) => {
    outcomes.set(job.id!, result);
  });
  return outcomes;
}

describe('outbox relay', () => {
  it('delivers only events whose transaction committed', async () => {
    await withSystem(handle.db, async (tx) => {
      await publishEvent(tx, 'files.version.created@v1', versionEvent());
      tx.rollback();
    }).catch(() => {});
    expect(await drain()).toBe(0);

    await publish();
    expect(await drain()).toBe(1);
    expect(await ingestJobCount()).toBe(1);
  });

  it('delivers each event exactly once with concurrent relays', async () => {
    for (let i = 0; i < 20; i++) await publish();
    const results = await Promise.all(
      [1, 2, 3].map(async () => {
        let n = 0;
        for (;;) {
          const batch = await relayOutboxBatch(handle.db, queues, {
            batchSize: 5,
            routes: TEST_ROUTES,
          });
          if (batch === 0) return n;
          n += batch;
        }
      }),
    );
    expect(results.reduce((a, b) => a + b, 0)).toBe(20);
    expect(await ingestJobCount()).toBe(20);
  });

  it('does not duplicate jobs when a relay crashed after enqueueing', async () => {
    const eventId = await publish();
    // Simulate a relay that enqueued the job, then died before committing.
    const [row] = await withSystem(handle.db, (tx) =>
      tx.select().from(schema.outbox).where(eq(schema.outbox.id, eventId)),
    );
    await queues.get('ingest')!.add(
      'files.version.created@v1',
      {
        eventId,
        type: 'files.version.created@v1',
        payload: row!.payload,
        actorId: null,
        occurredAt: row!.occurredAt.toISOString(),
      } as EventEnvelope,
      { jobId: eventId },
    );

    expect(await drain()).toBe(1);
    expect(await ingestJobCount()).toBe(1);
  });
});

describe('workers', () => {
  it('apply effects once even when an event is delivered twice', async () => {
    const { handler } = sampleHandler();
    const outcomes = runWorker(handler);
    const eventId = await publish();
    await drain();
    // Force a second delivery of the same event under a different job ID.
    const ingest = queues.get('ingest')!;
    const original = await waitFor(() => ingest.getJob(eventId));
    await ingest.add(original.name, original.data, { jobId: `${eventId}-again` });

    await waitFor(() => outcomes.size === 2);
    expect([...outcomes.values()].sort()).toEqual(['duplicate', 'processed']);
    expect(await effectCount(eventId)).toBe(1);
  });

  it('run slow preparation outside the transaction, pass its result on, and skip it for duplicates', async () => {
    const prepared: string[] = [];
    let txOpenDuringPrepare: boolean | null = null;
    const handler = defineHandler({
      name: 'test.prepared-ingest',
      event: 'files.version.created@v1',
      async prepare({ event }) {
        // No transaction yet: a fresh system read sees nothing claimed for this event.
        const [claim] = await withSystem(handle.db, (tx) =>
          tx.select().from(schema.processed).where(eq(schema.processed.eventId, event.eventId)),
        );
        txOpenDuringPrepare = claim !== undefined;
        prepared.push(event.eventId);
        return { checksum: `sum-of-${event.payload.versionId}` };
      },
      async handle({ tx, event, prepared: result }) {
        await publishEvent(tx, 'media.asset.created@v1', {
          assetId: event.eventId,
          spaceId: event.payload.spaceId,
          sourceVersionId: event.payload.versionId,
        });
        expect(result.checksum).toBe(`sum-of-${event.payload.versionId}`);
      },
    });
    const outcomes = runWorker(handler as unknown as ReturnType<typeof sampleHandler>['handler']);
    const eventId = await publish();
    await drain();
    await waitFor(() => outcomes.get(eventId) === 'processed');
    expect(txOpenDuringPrepare).toBe(false);
    expect(await effectCount(eventId)).toBe(1);

    // A redelivery is recognised before preparing again.
    const ingest = queues.get('ingest')!;
    const original = await waitFor(() => ingest.getJob(eventId));
    await ingest.add(original.name, original.data, { jobId: `${eventId}-again` });
    await waitFor(() => outcomes.size === 2);
    expect(prepared).toEqual([eventId]);
  });

  it('retry transient failures with backoff, roll back failed attempts, and log each retry', async () => {
    const { handler, calls } = sampleHandler({ failTimes: 2 });
    const outcomes = runWorker(handler);
    const eventId = await publish();
    await drain();

    await waitFor(() => outcomes.get(eventId) === 'processed');
    expect(calls).toEqual([1, 2, 3]);
    expect(await effectCount(eventId)).toBe(1);

    const retries = logLines.filter((l) => l.msg === 'job attempt failed; will retry');
    expect(retries.map((l) => [l.eventId, l.attempt, l.maxAttempts])).toEqual([
      [eventId, 1, 3],
      [eventId, 2, 3],
    ]);
    expect(await pendingDeadLetters(handle.db)).toHaveLength(0);
  });

  it('dead-letter exhausted jobs durably and replay them after a fix', async () => {
    let broken = true;
    const { handler, calls } = sampleHandler({ alwaysFail: () => broken });
    const outcomes = runWorker(handler);
    const eventId = await publish();
    await drain();

    const [dead] = await waitFor(async () => {
      const rows = (await pendingDeadLetters(handle.db)).filter((d) => d.eventId === eventId);
      return rows.length > 0 && rows;
    });
    expect(dead!.attempts).toBe(3);
    expect(dead!.handler).toBe('test.sample-ingest');
    expect(dead!.error).toMatch(/simulated transient failure on attempt 3/);
    expect(calls).toEqual([1, 2, 3]);
    expect(await effectCount(eventId)).toBe(0);
    expect(logLines.some((l) => l.msg === 'job failed permanently; dead-lettering')).toBe(true);

    broken = false; // "deploy the fix"
    expect(await replayDeadLetter(handle.db, queues, dead!.id)).toBe(true);
    await waitFor(() => [...outcomes.values()].includes('processed'));
    expect(await effectCount(eventId)).toBe(1);
    expect(await replayDeadLetter(handle.db, queues, dead!.id)).toBe(false);
  });

  it('dead-letter malformed payloads without retrying', async () => {
    const { handler, calls } = sampleHandler();
    runWorker(handler);
    const eventId = randomUUID();
    await queues.get('ingest')!.add(
      'files.version.created@v1',
      {
        eventId,
        type: 'files.version.created@v1',
        payload: { versionId: 'not-a-uuid' },
        actorId: null,
        occurredAt: new Date().toISOString(),
      } as unknown as EventEnvelope,
      { jobId: eventId },
    );

    const [dead] = await waitFor(async () => {
      const rows = (await pendingDeadLetters(handle.db)).filter((d) => d.eventId === eventId);
      return rows.length > 0 && rows;
    });
    expect(dead!.attempts).toBe(1);
    expect(dead!.error).toMatch(/invalid payload/);
    expect(calls).toEqual([]);
  });
});
