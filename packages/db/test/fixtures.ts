import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { withSystem, type Database, type Tx } from '../src/index.ts';
import {
  blobs,
  groupMembers,
  groups,
  nodes,
  spaceMembers,
  spaces,
  users,
} from '../src/schema/index.ts';

export interface World {
  alice: string;
  bob: string;
  carol: string;
  /** Personal space IDs. */
  personal: { alice: string; bob: string; carol: string };
  /** Team space: alice is owner; the "design" group (carol) has viewer access. */
  team: string;
  design: string;
}

/**
 * Three users with personal spaces, plus a team space shared with a group.
 * Every call uses fresh, uniquely named rows so tests stay independent.
 */
export async function seedWorld(db: Database): Promise<World> {
  const tag = randomUUID().slice(0, 8);
  return withSystem(db, async (tx) => {
    const [alice, bob, carol] = await tx
      .insert(users)
      .values(
        ['alice', 'bob', 'carol'].map((n) => ({
          email: `${n}+${tag}@example.test`,
          displayName: n,
        })),
      )
      .returning({ id: users.id });
    if (!alice || !bob || !carol) throw new Error('seed failed');

    const personal = {} as World['personal'];
    for (const [name, user] of Object.entries({ alice, bob, carol })) {
      const [space] = await tx
        .insert(spaces)
        .values({ kind: 'personal', name: `${name}'s files`, ownerUserId: user.id })
        .returning({ id: spaces.id });
      await tx
        .insert(spaceMembers)
        .values({ spaceId: space!.id, principalType: 'user', principalId: user.id, role: 'owner' });
      personal[name as keyof World['personal']] = space!.id;
    }

    const [design] = await tx
      .insert(groups)
      .values({ name: `design-${tag}` })
      .returning({ id: groups.id });
    await tx.insert(groupMembers).values({ groupId: design!.id, userId: carol.id });

    const [team] = await tx
      .insert(spaces)
      .values({ kind: 'team', name: `Marketing ${tag}` })
      .returning({ id: spaces.id });
    await tx.insert(spaceMembers).values([
      { spaceId: team!.id, principalType: 'user', principalId: alice.id, role: 'owner' },
      { spaceId: team!.id, principalType: 'group', principalId: design!.id, role: 'viewer' },
    ]);

    return {
      alice: alice.id,
      bob: bob.id,
      carol: carol.id,
      personal,
      team: team!.id,
      design: design!.id,
    };
  });
}

export async function createNode(
  tx: Tx,
  values: { spaceId: string; name: string; kind?: 'folder' | 'file'; parentId?: string },
) {
  const [node] = await tx
    .insert(nodes)
    .values({ kind: 'folder', ...values })
    .returning();
  if (!node) throw new Error('insert returned nothing');
  return node;
}

export const SHA = 'a'.repeat(64);

/** Records blobs in the ledger (system-only), as the upload path does before referencing them. */
export async function registerBlobs(db: Database, ...keys: string[]) {
  await withSystem(db, (tx) =>
    tx
      .insert(blobs)
      .values(keys.map((key) => ({ key, sizeBytes: 1, sha256: SHA })))
      .onConflictDoNothing(),
  );
}

/** Asserts that a promise rejects with the given PostgreSQL SQLSTATE code. */
export async function expectPgError(promise: Promise<unknown>, code: string) {
  const err: unknown = await promise.then(
    () => {
      throw new Error(`expected PostgreSQL error ${code}, but the query succeeded`);
    },
    (e: unknown) => e,
  );
  const pg = (err as { cause?: { code?: string } }).cause ?? (err as { code?: string });
  expect(pg.code, String(err)).toBe(code);
}

/** SQLSTATE for a row-level-security policy violation. */
export const RLS_VIOLATION = '42501';
