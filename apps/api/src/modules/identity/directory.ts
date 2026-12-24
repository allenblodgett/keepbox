import {
  applyDirectoryGroups,
  assertAttribute,
  assertFilter,
  authenticate,
  directoryConfig,
  DirectoryError,
  groupIndex,
  groupsOf,
  sealBindPassword,
  syncDirectory,
  testDirectory,
  withDirectory,
  type DirectoryRow,
  type DirectoryUser,
  type SyncResult,
} from '@keepbox/directory';
import { schema, withSystem, type Database, type GroupSyncMode } from '@keepbox/db';
import type { Logger } from '@keepbox/logger';
import { and, eq, sql } from 'drizzle-orm';
import { HttpError } from '../../http-error.ts';
import type { IdentityService, IssuedSession, RequestMeta } from './service.ts';

export interface DirectoryInput {
  name: string;
  url: string;
  startTls: boolean;
  caCert: string | null;
  bindDn: string;
  /** Undefined keeps the stored password. */
  bindPassword?: string | undefined;
  userBaseDn: string;
  userFilter: string;
  loginAttribute: string;
  idAttribute: string;
  emailAttribute: string;
  nameAttribute: string;
  groupBaseDn: string | null;
  groupFilter: string;
  groupMemberAttribute: string;
  groupNameAttribute: string;
  groupSync: GroupSyncMode;
  adminGroup: string | null;
  autoCreate: boolean;
  linkByEmail: boolean;
  deprovision: 'disable' | 'none';
  syncIntervalMinutes: number;
  enabled: boolean;
}

/**
 * LDAP and Active Directory (CLOUD-16, ADR-0032): sign-in with directory
 * passwords (checked by the directory; never stored), accounts created at
 * first sign-in, and the worker's scheduled sync keeping accounts, groups
 * and administrator rights in step.
 */
export class DirectoryService {
  readonly #db: Database;
  readonly #identity: IdentityService;
  readonly #log: Logger;
  readonly #appSecret: string;
  /** Plain ldap:// without StartTLS (development and tests only). */
  readonly #allowPlain: boolean;

  constructor(
    db: Database,
    identity: IdentityService,
    log: Logger,
    options: { appSecret: string; allowPlain: boolean },
  ) {
    this.#db = db;
    this.#identity = identity;
    this.#log = log;
    this.#appSecret = options.appSecret;
    this.#allowPlain = options.allowPlain;
  }

  async list(): Promise<DirectoryRow[]> {
    return withSystem(this.#db, (tx) =>
      tx.select().from(schema.directories).orderBy(schema.directories.name),
    );
  }

  async enabledCount(): Promise<number> {
    return (await this.list()).filter((d) => d.enabled).length;
  }

  async save(id: string | null, input: DirectoryInput): Promise<DirectoryRow> {
    // Validate what goes into searches before storing it.
    try {
      for (const a of [
        input.loginAttribute,
        input.idAttribute,
        input.emailAttribute,
        input.nameAttribute,
        input.groupMemberAttribute,
        input.groupNameAttribute,
      ])
        assertAttribute(a);
      assertFilter(input.userFilter);
      assertFilter(input.groupFilter);
      const url = new URL(input.url);
      if (url.protocol !== 'ldap:' && url.protocol !== 'ldaps:')
        throw new DirectoryError('The address must start with ldap:// or ldaps://');
      if (url.protocol === 'ldap:' && !input.startTls && !this.#allowPlain)
        throw new DirectoryError('Use ldaps:// or StartTLS so passwords are encrypted');
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    if (!id && !input.bindPassword)
      throw new HttpError(400, 'Enter the service account’s password');
    const values = {
      name: input.name.trim(),
      url: input.url.trim(),
      startTls: input.startTls,
      caCert: input.caCert?.trim() || null,
      bindDn: input.bindDn.trim(),
      userBaseDn: input.userBaseDn.trim(),
      userFilter: input.userFilter.trim(),
      loginAttribute: input.loginAttribute,
      idAttribute: input.idAttribute,
      emailAttribute: input.emailAttribute,
      nameAttribute: input.nameAttribute,
      groupBaseDn: input.groupBaseDn?.trim() || null,
      groupFilter: input.groupFilter.trim(),
      groupMemberAttribute: input.groupMemberAttribute,
      groupNameAttribute: input.groupNameAttribute,
      groupSync: input.groupSync,
      adminGroup: input.adminGroup?.trim() || null,
      autoCreate: input.autoCreate,
      linkByEmail: input.linkByEmail,
      deprovision: input.deprovision,
      syncIntervalMinutes: input.syncIntervalMinutes,
      enabled: input.enabled,
      ...(input.bindPassword && {
        bindPassword: sealBindPassword(this.#appSecret, input.bindPassword),
      }),
    };
    return withSystem(this.#db, async (tx) => {
      if (id) {
        const [row] = await tx
          .update(schema.directories)
          .set({ ...values, updatedAt: new Date() })
          .where(eq(schema.directories.id, id))
          .returning();
        if (!row) throw new HttpError(404, 'Not Found');
        return row;
      }
      const [row] = await tx
        .insert(schema.directories)
        .values({ ...values, bindPassword: values.bindPassword! })
        .returning();
      return row!;
    });
  }

  async remove(id: string) {
    await withSystem(this.#db, (tx) =>
      tx.delete(schema.directories).where(eq(schema.directories.id, id)),
    );
  }

  async test(id: string) {
    const dir = await this.#get(id);
    try {
      return await testDirectory(directoryConfig(dir, this.#appSecret), {
        allowPlain: this.#allowPlain,
      });
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  }

  async sync(id: string): Promise<SyncResult> {
    const dir = await this.#get(id);
    try {
      return await syncDirectory(this.#db, dir, this.#appSecret, this.#log, {
        allowPlain: this.#allowPlain,
      });
    } catch (err) {
      throw new HttpError(409, (err as Error).message);
    }
  }

  /**
   * Signs in with a directory password. Returns null when no directory knows
   * that person and password (the caller then answers like any wrong password).
   */
  async login(
    identifier: string,
    password: string,
    meta: RequestMeta,
  ): Promise<IssuedSession | null> {
    for (const dir of await this.list()) {
      if (!dir.enabled) continue;
      let entry: DirectoryUser | null;
      try {
        entry = await authenticate(directoryConfig(dir, this.#appSecret), identifier, password, {
          allowPlain: this.#allowPlain,
        });
      } catch (err) {
        // One unreachable directory doesn't stop sign-in with the others (or local passwords).
        this.#log.warn(
          { err: (err as Error).message, directory: dir.name },
          'directory sign-in check failed',
        );
        continue;
      }
      if (!entry) continue;
      const userId = await this.#resolve(dir, entry, meta);
      return this.#identity.sessionAfterDirectory(userId, meta);
    }
    return null;
  }

  /** Connects a directory entry to someone's existing account (they prove both). */
  async link(
    userId: string,
    directoryId: string,
    identifier: string,
    password: string,
    meta: RequestMeta,
  ) {
    const dir = await this.#get(directoryId);
    const entry = await authenticate(directoryConfig(dir, this.#appSecret), identifier, password, {
      allowPlain: this.#allowPlain,
    }).catch(() => null);
    if (!entry) throw new HttpError(401, 'The directory didn’t accept that name and password');
    await withSystem(this.#db, async (tx) => {
      const [taken] = await tx
        .select()
        .from(schema.directoryAccounts)
        .where(
          and(
            eq(schema.directoryAccounts.directoryId, dir.id),
            eq(schema.directoryAccounts.externalId, entry.externalId),
          ),
        );
      if (taken && taken.userId !== userId)
        throw new HttpError(
          409,
          'That directory account is connected to someone else’s Keepbox account',
        );
      if (!taken) {
        await tx
          .delete(schema.directoryAccounts)
          .where(
            and(
              eq(schema.directoryAccounts.userId, userId),
              eq(schema.directoryAccounts.directoryId, dir.id),
            ),
          );
        await tx.insert(schema.directoryAccounts).values({
          userId,
          directoryId: dir.id,
          externalId: entry.externalId,
          dn: entry.dn,
          username: entry.username,
          email: entry.email,
          lastSeenAt: new Date(),
        });
      }
      await this.#audit(tx, 'user.identity.linked', userId, dir, meta);
    });
  }

  async accountsOf(userId: string) {
    return withSystem(this.#db, (tx) =>
      tx
        .select({
          id: schema.directoryAccounts.id,
          directoryId: schema.directoryAccounts.directoryId,
          directoryName: schema.directories.name,
          username: schema.directoryAccounts.username,
          email: schema.directoryAccounts.email,
          lastSignInAt: schema.directoryAccounts.lastSignInAt,
        })
        .from(schema.directoryAccounts)
        .innerJoin(
          schema.directories,
          eq(schema.directories.id, schema.directoryAccounts.directoryId),
        )
        .where(eq(schema.directoryAccounts.userId, userId)),
    );
  }

  async unlink(
    userId: string,
    accountId: string,
    options: { selfService: boolean; otherWays: number },
  ) {
    const mine = await this.accountsOf(userId);
    const target = mine.find((a) => a.id === accountId);
    if (!target) throw new HttpError(404, 'Not Found');
    if (options.selfService && options.otherWays === 0 && mine.length === 1)
      throw new HttpError(409, 'This is your only way to sign in. Set a password first.');
    await withSystem(this.#db, async (tx) => {
      await tx.delete(schema.directoryAccounts).where(eq(schema.directoryAccounts.id, accountId));
      const dir = await tx
        .select()
        .from(schema.directories)
        .where(eq(schema.directories.id, target.directoryId));
      if (dir[0]) await applyDirectoryGroups(tx, { ...dir[0], adminGroup: null }, userId, []);
    });
  }

  /** The account a directory sign-in belongs to: connected, linked by email, or created. */
  async #resolve(dir: DirectoryRow, entry: DirectoryUser, meta: RequestMeta): Promise<string> {
    // Fresh groups at each sign-in, so changes count without waiting for the next sync.
    let groups: string[] = [];
    if (dir.groupSync !== 'off' || dir.adminGroup) {
      try {
        const config = directoryConfig(dir, this.#appSecret);
        const index = await withDirectory(config, (c) => groupIndex(c, config), {
          allowPlain: this.#allowPlain,
        });
        groups = groupsOf(index, entry.dn);
      } catch (err) {
        this.#log.warn(
          { err: (err as Error).message, directory: dir.name },
          'directory group lookup failed',
        );
      }
    }
    return withSystem(this.#db, async (tx) => {
      const [known] = await tx
        .select()
        .from(schema.directoryAccounts)
        .where(
          and(
            eq(schema.directoryAccounts.directoryId, dir.id),
            eq(schema.directoryAccounts.externalId, entry.externalId),
          ),
        );
      let userId = known?.userId;
      if (!userId) {
        if (!entry.email)
          throw new HttpError(
            403,
            'Your directory entry has no email address, which Keepbox needs.',
          );
        const [existing] = await tx
          .select()
          .from(schema.users)
          .where(sql`lower(${schema.users.email}) = ${entry.email.toLowerCase()}`);
        if (existing) {
          if (!dir.linkByEmail)
            throw new HttpError(
              409,
              'A Keepbox account with this email already exists. Sign in with its password, then connect the directory under Security settings.',
            );
          userId = existing.id;
          await this.#audit(tx, 'user.identity.linked', userId, dir, meta, { byEmail: true });
        } else {
          if (!dir.autoCreate)
            throw new HttpError(
              403,
              'There’s no Keepbox account for you yet. Ask your administrator to create one.',
            );
          const created = await this.#identity.createExternalUser(tx, {
            email: entry.email,
            displayName: entry.name || entry.username || entry.email.split('@')[0]!,
            isAdmin: false,
          });
          userId = created.id;
          await this.#audit(tx, 'user.created', userId, dir, meta, { via: 'directory' });
        }
        await tx.insert(schema.directoryAccounts).values({
          userId,
          directoryId: dir.id,
          externalId: entry.externalId,
          dn: entry.dn,
          username: entry.username,
          email: entry.email,
        });
      }
      await tx
        .update(schema.directoryAccounts)
        .set({
          dn: entry.dn,
          username: entry.username,
          email: entry.email,
          lastSignInAt: new Date(),
          lastSeenAt: new Date(),
        })
        .where(
          and(
            eq(schema.directoryAccounts.directoryId, dir.id),
            eq(schema.directoryAccounts.externalId, entry.externalId),
          ),
        );
      await applyDirectoryGroups(tx, dir, userId, groups);
      return userId;
    });
  }

  async #get(id: string): Promise<DirectoryRow> {
    const [row] = await withSystem(this.#db, (tx) =>
      tx.select().from(schema.directories).where(eq(schema.directories.id, id)),
    );
    if (!row) throw new HttpError(404, 'Not Found');
    return row;
  }

  async #audit(
    tx: Parameters<Parameters<typeof withSystem>[1]>[0],
    action: string,
    userId: string,
    dir: DirectoryRow,
    meta: RequestMeta,
    details: Record<string, unknown> = {},
  ) {
    await tx.insert(schema.auditEvents).values({
      action,
      actorUserId: userId,
      resourceType: 'identity.user',
      resourceId: userId,
      details: { directory: dir.name, ...details },
      ip: meta.ip,
    });
  }
}
