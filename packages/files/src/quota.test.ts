import { randomUUID } from 'node:crypto';
import { createDb, schema, withSystem, type DbHandle } from '@keepbox/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { assertQuota, QuotaExceededError } from './quota.ts';

let h: DbHandle;
let spaceId: string;

beforeAll(async () => {
  h = createDb(inject('databaseUrl'));
  spaceId = await withSystem(h.db, async (tx) => {
    const [u] = await tx
      .insert(schema.users)
      .values({ email: `quota+${randomUUID().slice(0, 8)}@example.test`, displayName: 'Quota' })
      .returning();
    const [s] = await tx
      .insert(schema.spaces)
      .values({ kind: 'personal', name: 'Quota test', ownerUserId: u!.id })
      .returning();
    return s!.id;
  });
});
afterAll(() => h.close());

/** Holds the space's quota lock in another transaction until `release` is called. */
async function holdLock() {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => (locked = r));
  const done = withSystem(h.db, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`quota:${spaceId}`}, 0))`);
    locked();
    await released;
  });
  await isLocked;
  return { release: () => (release(), done) };
}

const within = <T>(ms: number, p: Promise<T>) =>
  Promise.race([
    p.then(() => 'done' as const),
    new Promise<'waiting'>((r) => setTimeout(() => r('waiting'), ms)),
  ]);

describe('quota checks', () => {
  it('don’t make uploads into a space without a quota wait for each other', async () => {
    const lock = await holdLock();
    try {
      const check = withSystem(h.db, (tx) => assertQuota(tx, spaceId, 1_000, 0));
      expect(await within(1_000, check)).toBe('done');
    } finally {
      await lock.release();
    }
  });

  it('serialize uploads into a space with a quota, and enforce it', async () => {
    await withSystem(h.db, (tx) =>
      tx.update(schema.spaces).set({ quotaBytes: 10_000 }).where(eq(schema.spaces.id, spaceId)),
    );
    const lock = await holdLock();
    const check = withSystem(h.db, (tx) => assertQuota(tx, spaceId, 1_000, 0));
    expect(await within(500, check)).toBe('waiting');
    await lock.release();
    await check;
    await expect(
      withSystem(h.db, (tx) => assertQuota(tx, spaceId, 20_000, 0)),
    ).rejects.toBeInstanceOf(QuotaExceededError);
    // The installation's default quota counts as a quota too.
    await withSystem(h.db, (tx) =>
      tx.update(schema.spaces).set({ quotaBytes: null }).where(eq(schema.spaces.id, spaceId)),
    );
    await expect(
      withSystem(h.db, (tx) => assertQuota(tx, spaceId, 20_000, 10_000)),
    ).rejects.toBeInstanceOf(QuotaExceededError);
  });
});
