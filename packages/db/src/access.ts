import { eq, sql } from 'drizzle-orm';
import type { Database } from './index.ts';
import { groupMembers } from './schema/authz.ts';

/** A transaction handle; it has the same query API as `Database`. */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` in a transaction that acts as `userId`. Row-level security
 * (ADR-0013) limits every content query inside it to what that user can
 * reach through their spaces, groups and grants.
 */
export async function withPrincipal<T>(
  db: Database,
  userId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (!UUID.test(userId)) throw new TypeError(`invalid principal id: ${userId}`);
  return db.transaction(async (tx) => {
    // Set the user first: group memberships are themselves row-protected and
    // only visible to the member (ADR-0015).
    await tx.execute(sql`select set_config('app.principal_id', ${userId}, true)`);
    const groups = await tx
      .select({ id: groupMembers.groupId })
      .from(groupMembers)
      .where(eq(groupMembers.userId, userId));
    const principalIds = `{${[userId, ...groups.map((g) => g.id)].join(',')}}`;
    await tx.execute(sql`select set_config('app.principal_ids', ${principalIds}, true)`);
    return fn(tx);
  });
}

/**
 * Runs `fn` as a public share link (ADR-0018). The link is the only principal,
 * so row-level security exposes exactly what its grant covers (the shared item
 * and, for folders, everything inside), and nothing else.
 */
export async function withLink<T>(
  db: Database,
  linkId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (!UUID.test(linkId)) throw new TypeError(`invalid link id: ${linkId}`);
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('app.principal_id', '', true), set_config('app.principal_ids', ${`{${linkId}}`}, true)`,
    );
    return fn(tx);
  });
}

/**
 * Runs `fn` as the system (workers, migrations of data, admin tooling). Call it
 * explicitly. Code that forgets to choose a context sees no content at all.
 */
export async function withSystem<T>(db: Database, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.system', 'on', true)`);
    return fn(tx);
  });
}

/**
 * Runs `fn` with system privileges *inside* the caller's transaction, then
 * drops them again. The authorization engine uses it to apply changes it has
 * already authorized (grants, memberships), so the check and the write commit
 * atomically. Never call it before authorizing.
 */
export async function elevated<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
  // Restore whatever was set before, so elevating inside system work keeps it system work.
  const [prev] = await tx.execute<{ v: string | null }>(
    sql`select current_setting('app.system', true) as v`,
  );
  await tx.execute(sql`select set_config('app.system', 'on', true)`);
  try {
    return await fn();
  } finally {
    await tx.execute(sql`select set_config('app.system', ${prev?.v ?? ''}, true)`);
  }
}

export class UnsafeDatabaseRoleError extends Error {
  override name = 'UnsafeDatabaseRoleError';
}

/**
 * Superusers and BYPASSRLS roles silently ignore row-level security. Refuse to
 * run as one, so the per-user boundary can't be switched off by a
 * misconfigured DATABASE_URL.
 */
export async function assertRowSecurityEnforced(db: Database): Promise<void> {
  const rows = await db.execute<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
    sql`select rolname, rolsuper, rolbypassrls from pg_roles where rolname = current_user`,
  );
  const role = rows[0];
  if (role && (role.rolsuper || role.rolbypassrls)) {
    throw new UnsafeDatabaseRoleError(
      `Database role "${role.rolname}" is a superuser or has BYPASSRLS, which disables ` +
        'per-user access boundaries. Connect with a regular role (see README).',
    );
  }
}
