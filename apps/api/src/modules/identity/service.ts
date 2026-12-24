import { schema, withSystem, type Database, type Tx } from '@keepbox/db';
import type { Logger } from '@keepbox/logger';
import { timingSafeEqual } from 'node:crypto';
import {
  and,
  count,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  ne,
  notInArray,
  sql,
  type SQL,
} from 'drizzle-orm';
import {
  badRequest,
  conflict,
  forbidden,
  HttpError,
  tooManyRequests,
  unauthorized,
} from '../../http-error.ts';
import { createPersonalSpace } from '../authz/spaces.ts';
import {
  generateRecoveryCode,
  hashPassword,
  needsRehash,
  normalizeRecoveryCode,
  randomToken,
  SecretBox,
  sha256,
  timingDummyHash,
  verifyPassword,
  generateTemporaryPassword,
} from './crypto.ts';
import { generateTotpSecret, totpUri, verifyTotp } from './totp.ts';

type UserRow = typeof schema.users.$inferSelect;
type SessionRow = typeof schema.sessions.$inferSelect;

export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
}

export interface IdentityConfig {
  appSecret: string;
  publicUrl: string;
  instanceName: string;
  sessionIdleHours: number;
  sessionMaxHours: number;
  /** First-run setup needs this token (L4). Unset: a random one, see `setupToken`. */
  setupToken?: string | undefined;
}

/** Delivers password reset links. Email delivery arrives with notifications. */
export interface Notifier {
  passwordReset(to: { email: string; displayName: string }, link: string): Promise<void>;
  /** An administrator created the account; the link lets the person choose a password. */
  invitation(
    to: { email: string; displayName: string },
    link: string,
    invitedBy: string,
  ): Promise<void>;
  /** Whether email can actually be delivered (Admin → Email is set up). */
  canSend(): Promise<boolean>;
  /**
   * Tells the person an app was just signed in to their account, so an
   * approval they were tricked into (or didn't make) doesn't go unnoticed.
   */
  appApproved?(
    to: { email: string; displayName: string },
    app: { clientName: string; ip: string | null; approvedFromIp: string | null; at: Date },
  ): Promise<void>;
}

export interface Authenticated {
  user: UserRow & { mfaEnabled: boolean };
  session: SessionRow;
}

export interface IssuedSession {
  token: string;
  session: SessionRow;
  user: UserRow & { mfaEnabled: boolean };
}

/**
 * Lockout: every this many failures, sign-in pauses, for doubling delays.
 * Failures are forgotten after a quiet day (LOCKOUT_WINDOW_HOURS), so an
 * occasional wrong guess can't keep an account paused indefinitely.
 */
export const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_BASE_MINUTES = 15;
const LOCKOUT_MAX_MINUTES = 24 * 60;
export const LOCKOUT_WINDOW_HOURS = 24;
const RESET_TTL_MINUTES = 30;
/** Invitations last longer than resets: people don't always read email the same day. */
const INVITE_TTL_MINUTES = 3 * 24 * 60;
const RECENT_AUTH_MINUTES = 15;
const TOUCH_INTERVAL_MS = 60_000;
const RECOVERY_CODE_COUNT = 10;

const HOUR = 3_600_000;
/** App sessions (CLOUD-39): signed out after 30 idle days, and after 180 days at most. */
const APP_IDLE_DAYS = 30;
const APP_MAX_DAYS = 180;
const lower = (s: string) => s.trim().toLowerCase();

/**
 * Local accounts and sessions (CLOUD-14). Identity tables are credentials, so
 * everything here runs in system context; callers get back only what the
 * authenticated user may see about themselves.
 */
export class IdentityService {
  readonly #box: SecretBox;
  readonly #setupToken: string;
  readonly #setupTokenConfigured: boolean;
  private readonly db: Database;
  private readonly config: IdentityConfig;
  private readonly notifier: Notifier;
  private readonly log: Logger;

  constructor(db: Database, config: IdentityConfig, notifier: Notifier, log: Logger) {
    this.db = db;
    this.config = config;
    this.notifier = notifier;
    this.log = log;
    this.#box = new SecretBox(config.appSecret);
    this.#setupToken = config.setupToken || randomToken();
    this.#setupTokenConfigured = Boolean(config.setupToken);
  }

  /** The one-time token first-run setup asks for (printed to the log while setup is pending). */
  get setupToken(): string {
    return this.#setupToken;
  }

  // ---------------------------------------------------------------- accounts

  async needsSetup(): Promise<boolean> {
    const [row] = await withSystem(this.db, (tx) => tx.select({ n: count() }).from(schema.users));
    return (row?.n ?? 0) === 0;
  }

  /** First-run setup: creates the first administrator. Only possible while no users exist. */
  async setup(
    input: {
      email: string;
      displayName: string;
      password: string;
      setupToken?: string | undefined;
    },
    meta: RequestMeta,
  ): Promise<IssuedSession> {
    const given = Buffer.from(sha256(input.setupToken ?? ''));
    const expected = Buffer.from(sha256(this.#setupToken));
    if (!input.setupToken || !timingSafeEqual(given, expected)) {
      if (await this.needsSetup()) {
        // Where to find it, in case the start-up line has scrolled away.
        this.log.warn(
          this.#setupTokenConfigured
            ? 'First-run setup refused: wrong or missing setup token (see SETUP_TOKEN)'
            : `First-run setup refused: wrong or missing setup token. The setup token is ${this.#setupToken}`,
        );
        throw forbidden('Enter the setup token from the server’s log');
      }
      throw conflict('This installation is already set up');
    }
    return withSystem(this.db, async (tx) => {
      // Serialise concurrent setup attempts so exactly one can win.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('cloud:first-run-setup'))`);
      const [row] = await tx.select({ n: count() }).from(schema.users);
      if ((row?.n ?? 0) > 0) throw conflict('This installation is already set up');
      const user = await this.#createUser(tx, {
        email: input.email,
        displayName: input.displayName,
        password: input.password,
        isAdmin: true,
      });
      return this.#issueSession(tx, user, 1, meta);
    });
  }

  /**
   * Creates an account (administrators, CLOUD-42). Without a password a
   * temporary one is generated and returned once, and the person must choose
   * their own at first sign-in.
   */
  async createUser(
    input: {
      email: string;
      displayName: string;
      password?: string | undefined;
      isAdmin: boolean;
      mustChangePassword?: boolean | undefined;
      /** Email the person a link to choose their own password (needs Admin → Email). */
      invite?: boolean | undefined;
    },
    by?: { actorId: string; actorName: string; ip: string | null },
  ): Promise<{
    user: UserRow & { mfaEnabled: boolean };
    temporaryPassword: string | null;
    invited: boolean;
  }> {
    const invite = input.invite ?? false;
    if (invite && !(await this.notifier.canSend())) {
      throw conflict('Set up email under Administration → Email to send invitations');
    }
    // An invited account has an unusable random password until the link is used.
    const temporaryPassword = input.password || invite ? null : generateTemporaryPassword();
    const user = await withSystem(this.db, async (tx) => {
      const created = await this.#createUser(tx, {
        ...input,
        password: input.password ?? temporaryPassword ?? randomToken(),
        mustChangePassword: invite
          ? false
          : (input.mustChangePassword ?? temporaryPassword !== null),
      });
      if (by) {
        await tx.insert(schema.auditEvents).values({
          action: 'user.created',
          actorUserId: by.actorId,
          resourceType: 'identity.user',
          resourceId: created.id,
          details: {
            email: created.email,
            isAdmin: created.isAdmin,
            temporaryPassword: temporaryPassword !== null,
            invited: invite,
          },
          ip: by.ip,
        });
      }
      return created;
    });
    if (invite) {
      const link = await this.#issueResetLink(user.id, INVITE_TTL_MINUTES, by?.ip ?? null);
      await this.notifier.invitation(
        { email: user.email, displayName: user.displayName },
        link,
        by?.actorName ?? 'An administrator',
      );
    }
    return { user: { ...user, mfaEnabled: false }, temporaryPassword, invited: invite };
  }

  async #createUser(
    tx: Tx,
    input: {
      email: string;
      displayName: string;
      /** Null: no password at all (accounts that sign in through a provider, CLOUD-15). */
      password: string | null;
      isAdmin: boolean;
      mustChangePassword?: boolean;
    },
  ): Promise<UserRow> {
    const [existing] = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(sql`lower(${schema.users.email}) = ${lower(input.email)}`);
    if (existing) throw conflict('A user with this email already exists');
    const [user] = await tx
      .insert(schema.users)
      .values({
        email: input.email.trim(),
        displayName: input.displayName.trim(),
        isAdmin: input.isAdmin,
        mustChangePassword: input.mustChangePassword ?? false,
      })
      .returning();
    if (input.password !== null) {
      await tx
        .insert(schema.passwordCredentials)
        .values({ userId: user!.id, hash: await hashPassword(input.password) });
    }
    await createPersonalSpace(tx, user!.id, user!.displayName);
    return user!;
  }

  /** An account created at its first single sign-on (no password; CLOUD-15). */
  createExternalUser(
    tx: Tx,
    input: { email: string; displayName: string; isAdmin: boolean },
  ): Promise<UserRow> {
    return this.#createUser(tx, { ...input, password: null });
  }

  /**
   * A full session for someone the identity provider just authenticated. The
   * provider is the authenticator (its own MFA applies), so Keepbox's MFA step
   * isn't asked for again.
   */
  async sessionForSso(
    userId: string,
    meta: RequestMeta,
    sso: { providerId: string; idToken: string | null },
  ): Promise<IssuedSession> {
    return withSystem(this.db, async (tx) => {
      const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, userId));
      if (!user || user.status !== 'active') throw unauthorized('This account is disabled');
      await tx
        .update(schema.users)
        .set({ failedLoginCount: 0, lockedUntil: null, lastSignInAt: new Date() })
        .where(eq(schema.users.id, user.id));
      return this.#issueSession(tx, user, 1, meta, new Date(), sso);
    });
  }

  /**
   * A session after a directory password check (CLOUD-16). Unlike single
   * sign-on, Keepbox checked the password itself, so two-step verification
   * still applies when the person turned it on.
   */
  async sessionAfterDirectory(userId: string, meta: RequestMeta): Promise<IssuedSession> {
    return withSystem(this.db, async (tx) => {
      const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, userId));
      // Paused: the same answer as a wrong password (a 429 would confirm the password was right).
      if (!user || user.status !== 'active' || this.#isLocked(user))
        throw unauthorized('Invalid email or password');
      await tx
        .update(schema.users)
        .set({ failedLoginCount: 0, lockedUntil: null, lastSignInAt: new Date() })
        .where(eq(schema.users.id, user.id));
      const mfa = await this.#hasMfa(tx, user.id);
      return this.#issueSession(tx, user, mfa ? 0 : 1, meta);
    });
  }

  /**
   * A session for a desktop or mobile app the person approved in their
   * (fully signed-in) browser. Its own token: revoking it signs out only that app.
   */
  async appSession(
    userId: string,
    clientName: string,
    meta: RequestMeta & { aal?: number; authenticatedAt?: Date },
  ): Promise<IssuedSession> {
    return withSystem(this.db, async (tx) => {
      const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, userId));
      if (!user || user.status !== 'active') throw unauthorized('This account is disabled');
      // As strong as the browser session that approved it, and no more recent: an
      // approval isn't a fresh sign-in (it mustn't unlock changing security settings).
      return this.#issueSession(
        tx,
        user,
        Math.max(1, meta.aal ?? 1),
        meta,
        meta.authenticatedAt ?? new Date(),
        undefined,
        { clientName },
      );
    });
  }

  /** Emails the person that an app was signed in to their account (when email is set up). */
  notifyAppApproved(
    user: { id: string; email: string; displayName: string },
    app: { clientName: string; ip: string | null; approvedFromIp: string | null },
  ): void {
    if (!this.notifier.appApproved) return;
    // Not awaited: the approval shouldn't wait on (or fail with) email delivery.
    void this.notifier
      .appApproved({ email: user.email, displayName: user.displayName }, { ...app, at: new Date() })
      .catch((err: unknown) =>
        this.log.error({ err, userId: user.id }, 'app sign-in notice delivery failed'),
      );
  }

  /** Whether an account has a password (so it can still sign in without a provider). */
  async hasPassword(userId: string): Promise<boolean> {
    const [row] = await withSystem(this.db, (tx) =>
      tx
        .select({ userId: schema.passwordCredentials.userId })
        .from(schema.passwordCredentials)
        .where(eq(schema.passwordCredentials.userId, userId)),
    );
    return !!row;
  }

  // ----------------------------------------------------------------- sign-in

  /**
   * Password sign-in. Unknown emails, disabled accounts and wrong passwords
   * all produce the same 401 after the same amount of work. Repeated
   * failures lock the account with doubling delays.
   */
  async login(email: string, password: string, meta: RequestMeta): Promise<IssuedSession> {
    const user = await this.#findUserByEmail(email);
    // A paused account answers like an unknown email (same status, same work), so
    // the pause doesn't reveal which emails have accounts. Resetting the password
    // by email clears it.
    if (!user || this.#isLocked(user)) {
      await verifyPassword(await timingDummyHash(), password);
      throw unauthorized('Invalid email or password');
    }

    const [cred] = await withSystem(this.db, (tx) =>
      tx
        .select()
        .from(schema.passwordCredentials)
        .where(eq(schema.passwordCredentials.userId, user.id)),
    );
    // Accounts without a password (single sign-on, directory) do the same work too.
    const ok = cred
      ? await verifyPassword(cred.hash, password)
      : await verifyPassword(await timingDummyHash(), password).then(() => false);
    if (!ok || user.status !== 'active') {
      await this.#recordFailure(user.id);
      throw unauthorized('Invalid email or password');
    }

    return withSystem(this.db, async (tx) => {
      await tx
        .update(schema.users)
        .set({ failedLoginCount: 0, lockedUntil: null, lastSignInAt: new Date() })
        .where(eq(schema.users.id, user.id));
      if (cred && needsRehash(cred.hash)) {
        await tx
          .update(schema.passwordCredentials)
          .set({ hash: await hashPassword(password), updatedAt: new Date() })
          .where(eq(schema.passwordCredentials.userId, user.id));
      }
      const mfa = await this.#hasMfa(tx, user.id);
      // With MFA enabled the password alone yields a session that can only complete MFA.
      return this.#issueSession(tx, user, mfa ? 0 : 1, meta);
    });
  }

  /** Resolves a bearer token to a live session, sliding its idle timeout. */
  async authenticate(token: string): Promise<Authenticated | null> {
    if (!token || token.length > 200) return null;
    return withSystem(this.db, async (tx) => {
      const [row] = await tx
        .select({ session: schema.sessions, user: schema.users })
        .from(schema.sessions)
        .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
        .where(eq(schema.sessions.tokenHash, sha256(token)));
      if (!row) return null;
      const { session, user } = row;
      const now = Date.now();
      if (
        session.revokedAt ||
        session.expiresAt.getTime() <= now ||
        session.idleExpiresAt.getTime() <= now ||
        user.status !== 'active'
      ) {
        return null;
      }
      if (now - session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
        // Each kind keeps its own idle window: browsers hours, apps a month,
        // tokens none (they last until they expire or are revoked).
        const window =
          session.kind === 'browser'
            ? this.config.sessionIdleHours * HOUR
            : session.kind === 'app'
              ? APP_IDLE_DAYS * 24 * HOUR
              : Infinity;
        const idle = new Date(Math.min(now + window, session.expiresAt.getTime()));
        await tx
          .update(schema.sessions)
          .set({ lastSeenAt: new Date(now), idleExpiresAt: idle })
          .where(eq(schema.sessions.id, session.id));
        session.lastSeenAt = new Date(now);
        session.idleExpiresAt = idle;
      }
      return { session, user: { ...user, mfaEnabled: await this.#hasMfa(tx, user.id) } };
    });
  }

  async logout(sessionId: string): Promise<void> {
    await withSystem(this.db, (tx) =>
      this.#revoke(tx, eq(schema.sessions.id, sessionId), 'logout'),
    );
  }

  async listSessions(userId: string): Promise<SessionRow[]> {
    return withSystem(this.db, (tx) =>
      tx
        .select()
        .from(schema.sessions)
        .where(
          and(
            eq(schema.sessions.userId, userId),
            // Access tokens are listed on their own (CLOUD-52).
            notInArray(schema.sessions.kind, ['token', 'oauth']),
            isNull(schema.sessions.revokedAt),
            gt(schema.sessions.expiresAt, new Date()),
            gt(schema.sessions.idleExpiresAt, new Date()),
          ),
        )
        .orderBy(desc(schema.sessions.lastSeenAt)),
    );
  }

  /** Revokes one of the user's own sessions. Other users' session IDs simply don't match. */
  async revokeSession(userId: string, sessionId: string): Promise<boolean> {
    const n = await withSystem(this.db, (tx) =>
      this.#revoke(
        tx,
        and(eq(schema.sessions.userId, userId), eq(schema.sessions.id, sessionId)),
        'revoked_by_user',
      ),
    );
    return n > 0;
  }

  async revokeOtherSessions(userId: string, keepSessionId: string): Promise<number> {
    return withSystem(this.db, (tx) =>
      this.#revoke(
        tx,
        // Access tokens (automation) stay; they're revoked one by one (CLOUD-52).
        and(
          eq(schema.sessions.userId, userId),
          ne(schema.sessions.id, keepSessionId),
          notInArray(schema.sessions.kind, ['token', 'oauth']),
        ),
        'revoked_by_user',
      ),
    );
  }

  // --------------------------------------------------------------- passwords

  /**
   * Changes the password, signs out every other session, and rotates the
   * current one, so a token captured before the change stops working.
   */
  async changePassword(
    auth: Authenticated,
    currentPassword: string,
    newPassword: string,
    meta: RequestMeta,
  ): Promise<IssuedSession> {
    this.#assertNotLocked(auth.user);
    const [cred] = await withSystem(this.db, (tx) =>
      tx
        .select()
        .from(schema.passwordCredentials)
        .where(eq(schema.passwordCredentials.userId, auth.user.id)),
    );
    if (!cred || !(await verifyPassword(cred.hash, currentPassword))) {
      await this.#recordFailure(auth.user.id);
      throw forbidden('Current password is incorrect');
    }
    const hash = await hashPassword(newPassword);
    return withSystem(this.db, async (tx) => {
      await tx
        .update(schema.passwordCredentials)
        .set({ hash, updatedAt: new Date() })
        .where(eq(schema.passwordCredentials.userId, auth.user.id));
      await tx
        .update(schema.users)
        .set({ mustChangePassword: false })
        .where(eq(schema.users.id, auth.user.id));
      // Access tokens survive a password change (a reset revokes them too).
      await this.#revoke(
        tx,
        and(
          eq(schema.sessions.userId, auth.user.id),
          notInArray(schema.sessions.kind, ['token', 'oauth']),
        ),
        'password_changed',
      );
      return this.#issueSession(
        tx,
        { ...auth.user, mustChangePassword: false },
        auth.session.aal,
        meta,
      );
    });
  }

  /**
   * Starts a password reset. It always succeeds from the caller's point of
   * view, so it can't be used to discover which emails have accounts.
   */
  async requestPasswordReset(email: string, meta: RequestMeta): Promise<void> {
    const user = await this.#findUserByEmail(email);
    if (!user || user.status !== 'active') return;
    const link = await this.#issueResetLink(user.id, RESET_TTL_MINUTES, meta.ip);
    // Not awaited, so response timing doesn't reveal whether the account exists.
    void this.notifier
      .passwordReset({ email: user.email, displayName: user.displayName }, link)
      .catch((err: unknown) =>
        this.log.error({ err, userId: user.id }, 'password reset delivery failed'),
      );
  }

  /** A single-use link to choose a password. Only the newest link works. */
  async #issueResetLink(userId: string, ttlMinutes: number, ip: string | null) {
    const token = randomToken();
    await withSystem(this.db, async (tx) => {
      await tx
        .update(schema.passwordResets)
        .set({ usedAt: new Date() })
        .where(and(eq(schema.passwordResets.userId, userId), isNull(schema.passwordResets.usedAt)));
      await tx.insert(schema.passwordResets).values({
        userId,
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + ttlMinutes * 60_000),
        requestedIp: ip,
      });
    });
    return new URL(`/reset-password#token=${token}`, this.config.publicUrl).toString();
  }

  /**
   * Completes a reset. The token is single-use, every session is revoked, and
   * the lockout is cleared. MFA stays on, so an attacker who controls the
   * mailbox still needs the second factor.
   */
  async confirmPasswordReset(token: string, newPassword: string): Promise<void> {
    const hash = await hashPassword(newPassword);
    await withSystem(this.db, async (tx) => {
      const [reset] = await tx
        .update(schema.passwordResets)
        .set({ usedAt: new Date() })
        .where(
          and(
            eq(schema.passwordResets.tokenHash, sha256(token)),
            isNull(schema.passwordResets.usedAt),
            gt(schema.passwordResets.expiresAt, new Date()),
          ),
        )
        .returning();
      if (!reset) throw badRequest('This reset link is invalid or has expired');
      await tx
        .update(schema.passwordCredentials)
        .set({ hash, updatedAt: new Date() })
        .where(eq(schema.passwordCredentials.userId, reset.userId));
      await tx
        .update(schema.users)
        .set({ failedLoginCount: 0, lockedUntil: null, mustChangePassword: false })
        .where(eq(schema.users.id, reset.userId));
      await this.#revoke(tx, eq(schema.sessions.userId, reset.userId), 'password_reset');
      // Account recovery also disconnects apps (their refresh tokens would mint new sessions).
      await tx
        .update(schema.oauthGrants)
        .set({ revokedAt: new Date(), revokeReason: 'password_reset' })
        .where(
          and(eq(schema.oauthGrants.userId, reset.userId), isNull(schema.oauthGrants.revokedAt)),
        );
    });
  }

  // --------------------------------------------------------------------- MFA

  /** Begins TOTP enrollment. Needs a recent sign-in so an unattended session can't add a factor. */
  async enrollTotp(auth: Authenticated): Promise<{ secret: string; uri: string }> {
    this.#assertRecentAuth(auth.session);
    if (auth.user.mfaEnabled) throw conflict('Two-step verification is already enabled');
    const secret = generateTotpSecret();
    await withSystem(this.db, (tx) =>
      tx
        .insert(schema.mfaFactors)
        .values({ userId: auth.user.id, kind: 'totp', secretEncrypted: this.#box.encrypt(secret) })
        .onConflictDoUpdate({
          target: [schema.mfaFactors.userId, schema.mfaFactors.kind],
          set: { secretEncrypted: this.#box.encrypt(secret), verifiedAt: null, lastUsedStep: null },
        }),
    );
    return { secret, uri: totpUri(secret, auth.user.email, this.config.instanceName) };
  }

  /**
   * Confirms enrollment with a first code. Issues fresh recovery codes (shown
   * once) and rotates the session to assurance level 2.
   */
  async activateTotp(
    auth: Authenticated,
    code: string,
    meta: RequestMeta,
  ): Promise<IssuedSession & { recoveryCodes: string[] }> {
    return withSystem(this.db, async (tx) => {
      const [factor] = await tx
        .select()
        .from(schema.mfaFactors)
        .where(and(eq(schema.mfaFactors.userId, auth.user.id), eq(schema.mfaFactors.kind, 'totp')))
        .for('update');
      if (!factor || factor.verifiedAt) throw conflict('Start enrollment first');
      const step = verifyTotp(this.#box.decrypt(factor.secretEncrypted), code, factor.lastUsedStep);
      if (step === null) throw badRequest('That code is not valid; check the time on your device');
      await tx
        .update(schema.mfaFactors)
        .set({ verifiedAt: new Date(), lastUsedStep: step })
        .where(eq(schema.mfaFactors.id, factor.id));
      const recoveryCodes = await this.#replaceRecoveryCodes(tx, auth.user.id);
      await this.#revoke(tx, eq(schema.sessions.id, auth.session.id), 'rotated');
      const issued = await this.#issueSession(tx, auth.user, 2, meta, auth.session.authenticatedAt);
      return { ...issued, user: { ...issued.user, mfaEnabled: true }, recoveryCodes };
    });
  }

  /**
   * Completes sign-in for an MFA-pending session, with a TOTP code or a
   * one-time recovery code. Failures count toward the lockout, so 6-digit
   * codes can't be brute-forced.
   */
  async verifyMfa(
    auth: Authenticated,
    proof: { code: string } | { recoveryCode: string },
    meta: RequestMeta,
  ): Promise<IssuedSession> {
    if (auth.session.aal !== 0) throw conflict('This session does not need verification');
    this.#assertNotLocked(auth.user);

    const verified = await withSystem(this.db, async (tx) => {
      if ('code' in proof) {
        // Locked, so two requests with the same code can't both pass the lastUsedStep check.
        const [factor] = await tx
          .select()
          .from(schema.mfaFactors)
          .where(
            and(
              eq(schema.mfaFactors.userId, auth.user.id),
              isNotNull(schema.mfaFactors.verifiedAt),
            ),
          )
          .for('update');
        if (!factor) return false;
        const step = verifyTotp(
          this.#box.decrypt(factor.secretEncrypted),
          proof.code,
          factor.lastUsedStep,
        );
        if (step === null) return false;
        await tx
          .update(schema.mfaFactors)
          .set({ lastUsedStep: step })
          .where(eq(schema.mfaFactors.id, factor.id));
        return true;
      }
      const used = await tx
        .update(schema.recoveryCodes)
        .set({ usedAt: new Date() })
        .where(
          and(
            eq(schema.recoveryCodes.userId, auth.user.id),
            eq(
              schema.recoveryCodes.codeHash,
              this.#box.mac(normalizeRecoveryCode(proof.recoveryCode)),
            ),
            isNull(schema.recoveryCodes.usedAt),
          ),
        )
        .returning({ id: schema.recoveryCodes.id });
      return used.length > 0;
    });

    if (!verified) {
      await this.#recordFailure(auth.user.id);
      throw unauthorized('That code is not valid');
    }
    return withSystem(this.db, async (tx) => {
      await tx
        .update(schema.users)
        .set({ failedLoginCount: 0, lockedUntil: null })
        .where(eq(schema.users.id, auth.user.id));
      await this.#revoke(tx, eq(schema.sessions.id, auth.session.id), 'rotated');
      return this.#issueSession(tx, auth.user, 2, meta, auth.session.authenticatedAt);
    });
  }

  async disableMfa(
    auth: Authenticated,
    password: string,
    meta: RequestMeta,
  ): Promise<IssuedSession> {
    const [cred] = await withSystem(this.db, (tx) =>
      tx
        .select()
        .from(schema.passwordCredentials)
        .where(eq(schema.passwordCredentials.userId, auth.user.id)),
    );
    if (!cred || !(await verifyPassword(cred.hash, password))) {
      await this.#recordFailure(auth.user.id);
      throw forbidden('Password is incorrect');
    }
    return withSystem(this.db, async (tx) => {
      await tx.delete(schema.mfaFactors).where(eq(schema.mfaFactors.userId, auth.user.id));
      await tx.delete(schema.recoveryCodes).where(eq(schema.recoveryCodes.userId, auth.user.id));
      await this.#revoke(tx, eq(schema.sessions.id, auth.session.id), 'rotated');
      const issued = await this.#issueSession(tx, auth.user, 1, meta, auth.session.authenticatedAt);
      return { ...issued, user: { ...issued.user, mfaEnabled: false } };
    });
  }

  // ----------------------------------------------------------------- helpers

  async #findUserByEmail(email: string): Promise<UserRow | undefined> {
    const [user] = await withSystem(this.db, (tx) =>
      tx
        .select()
        .from(schema.users)
        .where(sql`lower(${schema.users.email}) = ${lower(email)}`),
    );
    return user;
  }

  #isLocked(user: UserRow) {
    return user.lockedUntil !== null && user.lockedUntil.getTime() > Date.now();
  }

  #assertNotLocked(user: UserRow) {
    if (this.#isLocked(user)) {
      throw tooManyRequests('Too many failed attempts. Try again later.');
    }
  }

  #assertRecentAuth(session: SessionRow) {
    if (session.aal < 1) throw unauthorized('Finish signing in first');
    if (Date.now() - session.authenticatedAt.getTime() > RECENT_AUTH_MINUTES * 60_000) {
      throw new HttpError(403, 'Please sign in again to change security settings');
    }
  }

  /**
   * Counts a failure. Every LOCKOUT_THRESHOLD-th failure pauses sign-in, each
   * pause twice as long as the last (up to a day). Between pauses
   * `locked_until` records when the latest failure was (a moment in the past,
   * so nothing is paused): after a quiet LOCKOUT_WINDOW_HOURS the count
   * starts over. No extra column needed.
   */
  async #recordFailure(userId: string) {
    await withSystem(this.db, (tx) =>
      tx.execute(sql`
        update identity.users u
        set failed_login_count = f.n,
            locked_until = case
              when f.n % ${LOCKOUT_THRESHOLD} = 0
              then now() + make_interval(mins => least(
                ${LOCKOUT_BASE_MINUTES} * power(2, least(f.n / ${LOCKOUT_THRESHOLD} - 1, 10))::int,
                ${LOCKOUT_MAX_MINUTES}))
              else greatest(u.locked_until, now() - interval '1 second') end
        from (
          select id,
                 case when locked_until is null
                        or locked_until < now() - make_interval(hours => ${LOCKOUT_WINDOW_HOURS})
                      then 1 else failed_login_count + 1 end as n
          from identity.users where id = ${userId}
        ) f
        where u.id = f.id`),
    );
  }

  async #hasMfa(tx: Tx, userId: string): Promise<boolean> {
    const [f] = await tx
      .select({ id: schema.mfaFactors.id })
      .from(schema.mfaFactors)
      .where(and(eq(schema.mfaFactors.userId, userId), isNotNull(schema.mfaFactors.verifiedAt)));
    return Boolean(f);
  }

  async #replaceRecoveryCodes(tx: Tx, userId: string): Promise<string[]> {
    await tx.delete(schema.recoveryCodes).where(eq(schema.recoveryCodes.userId, userId));
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
    await tx
      .insert(schema.recoveryCodes)
      .values(codes.map((c) => ({ userId, codeHash: this.#box.mac(normalizeRecoveryCode(c)) })));
    return codes;
  }

  async #revoke(tx: Tx, where: SQL | undefined, reason: string): Promise<number> {
    const rows = await tx
      .update(schema.sessions)
      .set({ revokedAt: new Date(), revokeReason: reason })
      .where(and(where, isNull(schema.sessions.revokedAt)))
      .returning({ id: schema.sessions.id });
    return rows.length;
  }

  /**
   * Always mints a brand-new token: sessions are never upgraded in place, so a
   * token observed before sign-in, MFA or a password change is useless after it.
   */
  async #issueSession(
    tx: Tx,
    user: UserRow,
    aal: number,
    meta: RequestMeta,
    authenticatedAt = new Date(),
    sso?: { providerId: string; idToken: string | null },
    app?: { clientName: string },
  ): Promise<IssuedSession> {
    const token = randomToken();
    const now = Date.now();
    // Apps stay signed in for months (used at least monthly); browsers for hours.
    const expiresAt = new Date(
      now + (app ? APP_MAX_DAYS * 24 : this.config.sessionMaxHours) * HOUR,
    );
    // An MFA-pending session gets 10 minutes to finish.
    const idle =
      aal === 0
        ? 10 * 60_000
        : app
          ? APP_IDLE_DAYS * 24 * HOUR
          : this.config.sessionIdleHours * HOUR;
    const [session] = await tx
      .insert(schema.sessions)
      .values({
        userId: user.id,
        tokenHash: sha256(token),
        aal,
        authenticatedAt,
        idleExpiresAt: new Date(Math.min(now + idle, expiresAt.getTime())),
        expiresAt: aal === 0 ? new Date(now + idle) : expiresAt,
        userAgent: meta.userAgent?.slice(0, 500) ?? null,
        ip: meta.ip,
        ...(sso && { ssoProviderId: sso.providerId, ssoIdToken: sso.idToken }),
        ...(app && { kind: 'app' as const, clientName: app.clientName }),
      })
      .returning();
    const mfaEnabled = aal === 2 || (await this.#hasMfa(tx, user.id));
    return { token, session: session!, user: { ...user, mfaEnabled } };
  }
}
