import { schema, withSystem, type Database, type Tx } from '@keepbox/db';
import type { Logger } from '@keepbox/logger';
import { openSecret, sealSecret } from '@keepbox/storage';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  groupIndex,
  groupsOf,
  listUsers,
  withDirectory,
  type DirectoryConfig,
  type DirectoryUser,
} from './ldap.ts';

export type DirectoryRow = typeof schema.directories.$inferSelect;

const SECRET_PURPOSE = 'directory-bind-password';

export const sealBindPassword = (appSecret: string, password: string) =>
  sealSecret(appSecret, password, SECRET_PURPOSE);

/** A stored directory as connection settings (opens the sealed service password). */
export function directoryConfig(row: DirectoryRow, appSecret: string): DirectoryConfig {
  return {
    url: row.url,
    startTls: row.startTls,
    caCert: row.caCert,
    bindDn: row.bindDn,
    bindPassword: openSecret(appSecret, row.bindPassword, SECRET_PURPOSE),
    userBaseDn: row.userBaseDn,
    userFilter: row.userFilter,
    loginAttribute: row.loginAttribute,
    idAttribute: row.idAttribute,
    emailAttribute: row.emailAttribute,
    nameAttribute: row.nameAttribute,
    groupBaseDn: row.groupBaseDn,
    groupFilter: row.groupFilter,
    groupMemberAttribute: row.groupMemberAttribute,
    groupNameAttribute: row.groupNameAttribute,
  };
}

/**
 * Puts someone in the Keepbox groups matching their directory groups (and,
 * with "create", makes missing ones). Only memberships a directory added are
 * ever removed. Returns how many memberships changed. System context.
 */
export async function applyDirectoryGroups(
  tx: Tx,
  dir: DirectoryRow,
  userId: string,
  names: string[],
): Promise<number> {
  let changes = 0;
  if (dir.groupSync !== 'off') {
    const wanted = [...new Set(names.map((n) => n.toLowerCase()))];
    if (dir.groupSync === 'create') {
      for (const name of names) {
        await tx
          .insert(schema.groups)
          .values({ name, description: `From ${dir.name}` })
          .onConflictDoNothing();
      }
    }
    const matching = wanted.length
      ? await tx
          .select({ id: schema.groups.id })
          .from(schema.groups)
          .where(inArray(sql`lower(${schema.groups.name})`, wanted))
      : [];
    const keep = new Set(matching.map((g) => g.id));
    for (const g of matching) {
      const [member] = await tx
        .select()
        .from(schema.groupMembers)
        .where(and(eq(schema.groupMembers.groupId, g.id), eq(schema.groupMembers.userId, userId)));
      if (member) continue;
      await tx.insert(schema.groupMembers).values({ groupId: g.id, userId });
      await tx
        .insert(schema.directoryGroupMemberships)
        .values({ userId, groupId: g.id, directoryId: dir.id })
        .onConflictDoNothing();
      changes++;
    }
    const earlier = await tx
      .select()
      .from(schema.directoryGroupMemberships)
      .where(
        and(
          eq(schema.directoryGroupMemberships.userId, userId),
          eq(schema.directoryGroupMemberships.directoryId, dir.id),
        ),
      );
    for (const e of earlier) {
      if (keep.has(e.groupId)) continue;
      await tx
        .delete(schema.groupMembers)
        .where(
          and(eq(schema.groupMembers.groupId, e.groupId), eq(schema.groupMembers.userId, userId)),
        );
      await tx
        .delete(schema.directoryGroupMemberships)
        .where(
          and(
            eq(schema.directoryGroupMemberships.userId, userId),
            eq(schema.directoryGroupMemberships.groupId, e.groupId),
            eq(schema.directoryGroupMemberships.directoryId, dir.id),
          ),
        );
      changes++;
    }
  }

  // Administrators: granted by the admin group, removed with it (never ones given in Keepbox).
  if (dir.adminGroup) {
    const inGroup = names.some((n) => n.toLowerCase() === dir.adminGroup!.toLowerCase());
    const [account] = await tx
      .select()
      .from(schema.directoryAccounts)
      .where(
        and(
          eq(schema.directoryAccounts.userId, userId),
          eq(schema.directoryAccounts.directoryId, dir.id),
        ),
      );
    const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, userId));
    if (account && user) {
      if (inGroup && !user.isAdmin) {
        await tx.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, userId));
        await tx
          .update(schema.directoryAccounts)
          .set({ adminFromDirectory: true })
          .where(eq(schema.directoryAccounts.id, account.id));
        changes++;
      } else if (!inGroup && user.isAdmin && account.adminFromDirectory) {
        await tx.update(schema.users).set({ isAdmin: false }).where(eq(schema.users.id, userId));
        await tx
          .update(schema.directoryAccounts)
          .set({ adminFromDirectory: false })
          .where(eq(schema.directoryAccounts.id, account.id));
        changes++;
      }
    }
  }
  return changes;
}

export interface SyncResult {
  people: number;
  updated: number;
  disabled: number;
  reenabled: number;
  groupChanges: number;
}

/** Above this share of connected accounts missing at once, sync stops instead of disabling them. */
const MAX_MISSING_SHARE = 0.5;

/**
 * Brings connected accounts in step with the directory: names and emails,
 * groups (with nesting) and administrator rights; accounts whose entry is
 * gone or disabled are disabled (and come back with it). New people get
 * their account at first sign-in. If the directory suddenly returns far
 * fewer people than before (an outage or a wrong filter), nothing is
 * disabled and the sync reports an error instead.
 */
export async function syncDirectory(
  db: Database,
  dir: DirectoryRow,
  appSecret: string,
  log: Logger,
  options: { allowPlain?: boolean } = {},
): Promise<SyncResult> {
  const started = Date.now();
  try {
    const config = directoryConfig(dir, appSecret);
    const { users, index } = await withDirectory(
      config,
      async (client) => ({
        users: await listUsers(client, config),
        index:
          dir.groupSync !== 'off' || dir.adminGroup
            ? await groupIndex(client, config)
            : { groups: new Map() },
      }),
      options,
    );
    const byId = new Map<string, DirectoryUser>(users.map((u) => [u.externalId, u]));

    const result = await withSystem(db, async (tx) => {
      const accounts = await tx
        .select({ a: schema.directoryAccounts, user: schema.users })
        .from(schema.directoryAccounts)
        .innerJoin(schema.users, eq(schema.users.id, schema.directoryAccounts.userId))
        .where(eq(schema.directoryAccounts.directoryId, dir.id));
      const missing = accounts.filter((x) => {
        const e = byId.get(x.a.externalId);
        return !e || e.disabled;
      });
      if (
        accounts.length > 0 &&
        missing.length > 2 &&
        missing.length / accounts.length > MAX_MISSING_SHARE
      ) {
        throw new Error(
          `The directory no longer lists ${missing.length} of ${accounts.length} connected people. ` +
            'Nothing was disabled: check the directory settings, or switch off deprovisioning to proceed.',
        );
      }

      const r: SyncResult = {
        people: users.length,
        updated: 0,
        disabled: 0,
        reenabled: 0,
        groupChanges: 0,
      };
      for (const { a, user } of accounts) {
        const entry = byId.get(a.externalId);
        if (!entry || entry.disabled) {
          if (dir.deprovision === 'disable' && user.status === 'active') {
            await tx
              .update(schema.users)
              .set({ status: 'disabled' })
              .where(eq(schema.users.id, user.id));
            await tx
              .update(schema.directoryAccounts)
              .set({ disabledBySync: true })
              .where(eq(schema.directoryAccounts.id, a.id));
            await audit(tx, 'user.disabled', user.id, dir, { reason: 'removed from directory' });
            r.disabled++;
          }
          continue;
        }
        // The directory is the source of truth for names and emails.
        const changes: { displayName?: string; email?: string } = {};
        if (entry.name && entry.name !== user.displayName) changes.displayName = entry.name;
        if (entry.email && entry.email.toLowerCase() !== user.email.toLowerCase()) {
          const [taken] = await tx
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(sql`lower(${schema.users.email}) = ${entry.email.toLowerCase()}`);
          if (!taken) changes.email = entry.email;
        }
        if (Object.keys(changes).length) {
          await tx.update(schema.users).set(changes).where(eq(schema.users.id, user.id));
          r.updated++;
        }
        if (a.disabledBySync && user.status === 'disabled') {
          await tx
            .update(schema.users)
            .set({ status: 'active' })
            .where(eq(schema.users.id, user.id));
          await audit(tx, 'user.enabled', user.id, dir, { reason: 'back in directory' });
          r.reenabled++;
        }
        await tx
          .update(schema.directoryAccounts)
          .set({
            dn: entry.dn,
            username: entry.username,
            email: entry.email,
            lastSeenAt: new Date(),
            disabledBySync: false,
          })
          .where(eq(schema.directoryAccounts.id, a.id));
        r.groupChanges += await applyDirectoryGroups(tx, dir, user.id, groupsOf(index, entry.dn));
      }
      return r;
    });
    await record(db, dir.id, result, null);
    log.info({ directory: dir.name, ...result, ms: Date.now() - started }, 'directory sync');
    return result;
  } catch (err) {
    const message = (err as Error).message.slice(0, 500);
    await record(db, dir.id, null, message);
    log.warn({ directory: dir.name, err: message }, 'directory sync failed');
    throw err;
  }
}

async function record(db: Database, id: string, result: SyncResult | null, error: string | null) {
  await withSystem(db, (tx) =>
    tx
      .update(schema.directories)
      .set({
        lastSyncAt: new Date(),
        lastSyncError: error,
        ...(result && {
          lastSyncResult:
            `${result.people} people · ${result.updated} updated · ${result.disabled} disabled · ` +
            `${result.reenabled} re-enabled · ${result.groupChanges} group changes`,
        }),
      })
      .where(eq(schema.directories.id, id)),
  );
}

async function audit(
  tx: Tx,
  action: string,
  userId: string,
  dir: DirectoryRow,
  details: Record<string, unknown>,
) {
  await tx.insert(schema.auditEvents).values({
    action,
    actorUserId: null,
    resourceType: 'identity.user',
    resourceId: userId,
    details: { directory: dir.name, ...details },
  });
}

/** Directories whose next sync is due (for the worker's schedule). */
export async function dueDirectories(db: Database, now = new Date()): Promise<DirectoryRow[]> {
  const rows = await withSystem(db, (tx) =>
    tx.select().from(schema.directories).where(eq(schema.directories.enabled, true)),
  );
  return rows.filter(
    (d) =>
      !d.lastSyncAt || now.getTime() - d.lastSyncAt.getTime() >= d.syncIntervalMinutes * 60_000,
  );
}
