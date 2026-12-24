import type { Scope } from '@keepbox/contracts';
import { schema, withSystem, type Database } from '@keepbox/db';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { HttpError } from '../../http-error.ts';
import { randomToken, sha256 } from './crypto.ts';
import type { Authenticated } from './service.ts';

/** Recognisable to secret scanners (GitHub, GitLab…), like ghp_ or glpat-. */
export const TOKEN_PREFIX = 'cloud_pat_';
const RECENT_AUTH_MS = 15 * 60_000;
const MAX_DAYS = 366;
/** "No expiry" (service accounts): still a date, ten years out. */
const NEVER_MS = 10 * 365 * 86_400_000;

export interface TokenInfo {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

/**
 * Access tokens for scripts, integrations and service accounts (CLOUD-52,
 * ADR-0035). They are sessions of kind `token` with scopes, so revocation,
 * expiry and "last used" work exactly like everywhere else.
 */
export class AccessTokens {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  /**
   * Creates a token. A person needs a recent sign-in in a browser (tokens
   * can't make tokens). Administrators make them for service accounts.
   */
  async create(
    by: Authenticated,
    input: { userId: string; name: string; scopes: Scope[]; expiresInDays: number | null },
  ): Promise<{ token: string; info: TokenInfo }> {
    if (by.session.kind !== 'browser')
      throw new HttpError(403, 'Create access tokens in the browser');
    const forSelf = input.userId === by.user.id;
    if (forSelf && Date.now() - by.session.authenticatedAt.getTime() > RECENT_AUTH_MS)
      throw new HttpError(403, 'Please sign in again to create an access token');
    if (input.scopes.length === 0) throw new HttpError(400, 'Choose at least one scope');
    return withSystem(this.#db, async (tx) => {
      const [owner] = await tx.select().from(schema.users).where(eq(schema.users.id, input.userId));
      if (!owner || owner.status !== 'active') throw new HttpError(404, 'Not Found');
      if (!forSelf && !(by.user.isAdmin && owner.isService))
        throw new HttpError(403, 'Only administrators make tokens, and only for service accounts');
      if (input.scopes.includes('admin') && !owner.isAdmin)
        throw new HttpError(403, 'Only administrators’ tokens can have the admin scope');
      if (input.expiresInDays === null && !owner.isService)
        throw new HttpError(400, `Personal tokens expire within ${MAX_DAYS} days`);
      const days = input.expiresInDays;
      if (days !== null && (days < 1 || days > MAX_DAYS))
        throw new HttpError(400, `Choose between 1 and ${MAX_DAYS} days`);
      const expiresAt = new Date(Date.now() + (days === null ? NEVER_MS : days * 86_400_000));
      const token = `${TOKEN_PREFIX}${randomToken()}`;
      const [row] = await tx
        .insert(schema.sessions)
        .values({
          userId: owner.id,
          tokenHash: sha256(token),
          aal: 1,
          kind: 'token',
          scopes: [...new Set(input.scopes)],
          clientName: input.name.trim().slice(0, 100),
          authenticatedAt: new Date(),
          idleExpiresAt: expiresAt,
          expiresAt,
        })
        .returning();
      await tx.insert(schema.auditEvents).values({
        action: 'token.created',
        actorUserId: by.user.id,
        resourceType: 'identity.user',
        resourceId: owner.id,
        details: { name: row!.clientName, scopes: row!.scopes },
      });
      return { token, info: info(row!, days === null) };
    });
  }

  async list(userId: string): Promise<TokenInfo[]> {
    const rows = await withSystem(this.#db, (tx) =>
      tx
        .select()
        .from(schema.sessions)
        .where(
          and(
            eq(schema.sessions.userId, userId),
            eq(schema.sessions.kind, 'token'),
            isNull(schema.sessions.revokedAt),
            gt(schema.sessions.expiresAt, new Date()),
          ),
        )
        .orderBy(desc(schema.sessions.createdAt)),
    );
    return rows.map((r) =>
      info(r, r.expiresAt.getTime() - r.createdAt.getTime() > MAX_DAYS * 86_400_000),
    );
  }

  async revoke(by: Authenticated, userId: string, id: string): Promise<void> {
    const rows = await withSystem(this.#db, (tx) =>
      tx
        .update(schema.sessions)
        .set({ revokedAt: new Date(), revokeReason: 'token_revoked' })
        .where(
          and(
            eq(schema.sessions.id, id),
            eq(schema.sessions.userId, userId),
            eq(schema.sessions.kind, 'token'),
            isNull(schema.sessions.revokedAt),
          ),
        )
        .returning({ id: schema.sessions.id, name: schema.sessions.clientName }),
    );
    if (rows.length === 0) throw new HttpError(404, 'Not Found');
    await withSystem(this.#db, (tx) =>
      tx.insert(schema.auditEvents).values({
        action: 'token.revoked',
        actorUserId: by.user.id,
        resourceType: 'identity.user',
        resourceId: userId,
        details: { name: rows[0]!.name },
      }),
    );
  }

  // ---- service accounts -------------------------------------------------------------

  async serviceAccounts() {
    return withSystem(this.#db, (tx) =>
      tx
        .select({
          id: schema.users.id,
          name: schema.users.displayName,
          email: schema.users.email,
          status: schema.users.status,
          createdAt: schema.users.createdAt,
        })
        .from(schema.users)
        .where(eq(schema.users.isService, true))
        .orderBy(schema.users.displayName),
    );
  }

  /** A non-person account for automation: share things with it, give it tokens. */
  async createServiceAccount(
    by: Authenticated,
    name: string,
    createPersonalSpace: (
      tx: Parameters<Parameters<typeof withSystem>[1]>[0],
      userId: string,
      name: string,
    ) => Promise<unknown>,
  ) {
    return withSystem(this.#db, async (tx) => {
      const slug =
        name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 30) || 'service';
      const [user] = await tx
        .insert(schema.users)
        .values({
          // Never mailed: .invalid is reserved and can't receive email.
          email: `${slug}-${randomToken().slice(0, 6).toLowerCase()}@service.invalid`,
          displayName: name.trim().slice(0, 100),
          isService: true,
        })
        .returning();
      await createPersonalSpace(tx, user!.id, user!.displayName);
      await tx.insert(schema.auditEvents).values({
        action: 'service_account.created',
        actorUserId: by.user.id,
        resourceType: 'identity.user',
        resourceId: user!.id,
        details: { name: user!.displayName },
      });
      return { id: user!.id, name: user!.displayName, email: user!.email };
    });
  }
}

function info(r: typeof schema.sessions.$inferSelect, never: boolean): TokenInfo {
  return {
    id: r.id,
    name: r.clientName ?? 'Token',
    scopes: r.scopes ?? [],
    createdAt: r.createdAt.toISOString(),
    lastUsedAt:
      r.lastSeenAt.getTime() - r.createdAt.getTime() > 1000 ? r.lastSeenAt.toISOString() : null,
    expiresAt: never ? null : r.expiresAt.toISOString(),
  };
}
