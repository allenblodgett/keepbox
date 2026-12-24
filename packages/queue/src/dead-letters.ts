import { schema, withSystem, type Database } from '@keepbox/db';
import { and, eq, isNull } from 'drizzle-orm';
import type { EventEnvelope } from './events.ts';
import type { QueueName, Queues } from './queues.ts';

/** Dead letters that haven't been replayed yet, oldest first. */
export function pendingDeadLetters(db: Database) {
  return withSystem(db, (tx) =>
    tx
      .select()
      .from(schema.deadLetters)
      .where(isNull(schema.deadLetters.replayedAt))
      .orderBy(schema.deadLetters.failedAt),
  );
}

/**
 * Re-enqueues a dead-lettered job, typically after a fix was deployed. Replays
 * are safe because handlers are idempotent (see worker.ts). Returns false if
 * the dead letter doesn't exist or was already replayed.
 */
export async function replayDeadLetter(db: Database, queues: Queues, id: string): Promise<boolean> {
  return withSystem(db, async (tx) => {
    const [row] = await tx
      .update(schema.deadLetters)
      .set({ replayedAt: new Date() })
      .where(and(eq(schema.deadLetters.id, id), isNull(schema.deadLetters.replayedAt)))
      .returning();
    if (!row) return false;
    const queue = queues.get(row.queue as QueueName);
    if (!queue) throw new Error(`queue ${row.queue} is not configured`);
    const envelope = row.payload as EventEnvelope;
    // A new job ID: the original failed job may still be retained under the event ID.
    await queue.add(envelope.type, envelope, { jobId: `${envelope.eventId}-replay-${row.id}` });
    return true;
  });
}
