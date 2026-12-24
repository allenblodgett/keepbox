import { createHash } from 'node:crypto';
import { schema, withSystem, type Database, type GroupSyncMode, type Tx } from '@keepbox/db';
import type { Logger } from '@keepbox/logger';
import { openSecret, sealSecret } from '@keepbox/storage';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import * as oidc from 'openid-client';
import { HttpError } from '../../http-error.ts';
import type { IdentityService, IssuedSession, RequestMeta } from './service.ts';

/** Purpose labels for sealed values, so one can't be swapped for another. */
const SECRET_PURPOSE = 'sso-client-secret';
const ID_TOKEN_PURPOSE = 'sso-id-token';
const STATE_TTL_MS = 10 * 60_000;
const DISCOVERY_TTL_MS = 10 * 60_000;

export type ProviderRow = typeof schema.ssoProviders.$inferSelect;

export interface ProviderInput {
  slug: string;
  name: string;
  issuer: string;
  clientId: string;
  /** Undefined keeps the stored secret; null removes it. */
  clientSecret?: string | null | undefined;
  scopes: string;
  enabled: boolean;
  autoCreate: boolean;
  trustEmail: boolean;
  selectAccount: boolean;
  allowedDomains: string[];
  linkByEmail: boolean;
  groupsClaim: string;
  groupSync: GroupSyncMode;
  adminGroup: string | null;
  endSession: boolean;
}

/** Why a sign-in didn't work, as a code the sign-in page explains. */
export type SsoErrorCode =
  | 'unknown_provider'
  | 'expired'
  | 'provider_error'
  | 'denied'
  | 'no_email'
  | 'email_not_verified'
  | 'domain_not_allowed'
  | 'no_account'
  | 'account_exists'
  | 'disabled'
  | 'already_linked';

export class SsoError extends Error {
  override name = 'SsoError';
  readonly code: SsoErrorCode;
  /** Where the sign-in was headed, once known: a retry should still go there. */
  returnTo: string | null = null;
  constructor(code: SsoErrorCode, message = code) {
    super(message);
    this.code = code;
  }
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('base64url');

/**
 * Whether the provider vouches for the email address. Microsoft Entra ID sends
 * no `email_verified`; its optional `xms_edov` claim says the address's domain
 * is verified for the tenant. Or the administrator trusts the provider outright.
 */
export function emailVerified(claims: Record<string, unknown>, trusted: boolean): boolean {
  const yes = (v: unknown) => v === true || v === 'true' || v === 1 || v === '1';
  return trusted || yes(claims.email_verified) || yes(claims.xms_edov);
}

/** Control characters (which browsers strip from URLs, turning `/\t/x` into `//x`) and backslashes. */
// eslint-disable-next-line no-control-regex
const UNSAFE_URL_CHARS = /[\u0000-\u001f\u007f\\]/;

/**
 * Only paths inside this site: never another origin (open-redirect safe).
 * The value is parsed against a placeholder origin and must stay on it, and
 * neither it nor its percent-decoded form may hold control characters or
 * backslashes, or begin with `//`.
 */
export function safeReturnTo(value: string | undefined | null): string {
  const fallback = '/files';
  if (!value || value.length > 500 || !value.startsWith('/')) return fallback;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return fallback;
  }
  for (const v of [value, decoded])
    if (UNSAFE_URL_CHARS.test(v) || v.startsWith('//')) return fallback;
  try {
    const base = new URL('http://return-to.invalid');
    const url = new URL(value, base);
    if (url.origin !== base.origin) return fallback;
    const path = `${url.pathname}${url.search}${url.hash}`;
    if (!path.startsWith('/') || path.startsWith('//')) return fallback;
    return path;
  } catch {
    return fallback;
  }
}

/**
 * Single sign-on with OpenID Connect providers (CLOUD-15, ADR-0031): the
 * authorization code flow with PKCE, state and nonce, validated by
 * openid-client. Accounts are created at first sign-in when allowed, linked
 * by the person themselves (or by verified email when the provider is
 * trusted to), and kept in step with the provider's groups and admin group.
 */
export class SsoService {
  readonly #db: Database;
  readonly #identity: IdentityService;
  readonly #log: Logger;
  readonly #appSecret: string;
  readonly #publicUrl: string;
  /** Allow plain-http providers (development and tests only). */
  readonly #allowHttp: boolean;
  readonly #configs = new Map<string, { at: number; key: string; config: oidc.Configuration }>();

  constructor(
    db: Database,
    identity: IdentityService,
    log: Logger,
    options: { appSecret: string; publicUrl: string; allowHttp: boolean },
  ) {
    this.#db = db;
    this.#identity = identity;
    this.#log = log;
    this.#appSecret = options.appSecret;
    this.#publicUrl = options.publicUrl;
    this.#allowHttp = options.allowHttp;
  }

  redirectUri(slug: string) {
    return new URL(`/api/v1/auth/sso/${slug}/callback`, this.#publicUrl).toString();
  }

  // ------------------------------------------------------------ administration

  async providers(): Promise<ProviderRow[]> {
    return withSystem(this.#db, (tx) =>
      tx.select().from(schema.ssoProviders).orderBy(schema.ssoProviders.name),
    );
  }

  /** What the sign-in page offers. */
  async enabledProviders(): Promise<{ slug: string; name: string }[]> {
    const rows = await this.providers();
    return rows.filter((p) => p.enabled).map((p) => ({ slug: p.slug, name: p.name }));
  }

  /** Checks the provider answers discovery before saving it. */
  async save(id: string | null, input: ProviderInput): Promise<ProviderRow> {
    const issuer = this.#checkIssuer(input.issuer);
    let secret: string | null | undefined;
    if (input.clientSecret === undefined) secret = undefined;
    else if (input.clientSecret === null || input.clientSecret === '') secret = null;
    else secret = sealSecret(this.#appSecret, input.clientSecret, SECRET_PURPOSE);

    const values = {
      slug: input.slug,
      name: input.name.trim(),
      issuer,
      clientId: input.clientId.trim(),
      scopes: input.scopes.trim() || 'openid email profile',
      enabled: input.enabled,
      autoCreate: input.autoCreate,
      trustEmail: input.trustEmail,
      selectAccount: input.selectAccount,
      allowedDomains: input.allowedDomains
        .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
        .filter(Boolean),
      linkByEmail: input.linkByEmail,
      groupsClaim: input.groupsClaim.trim() || 'groups',
      groupSync: input.groupSync,
      adminGroup: input.adminGroup?.trim() || null,
      endSession: input.endSession,
      ...(secret !== undefined && { clientSecret: secret }),
    };
    if (!values.scopes.split(/\s+/).includes('openid'))
      throw new HttpError(400, 'Scopes must include “openid”');

    const row = await withSystem(this.#db, async (tx) => {
      const [conflict] = await tx
        .select({ id: schema.ssoProviders.id })
        .from(schema.ssoProviders)
        .where(eq(schema.ssoProviders.slug, values.slug));
      if (conflict && conflict.id !== id)
        throw new HttpError(409, 'Another provider uses that short name');
      if (id) {
        const [updated] = await tx
          .update(schema.ssoProviders)
          .set({ ...values, updatedAt: new Date() })
          .where(eq(schema.ssoProviders.id, id))
          .returning();
        if (!updated) throw new HttpError(404, 'Not Found');
        return updated;
      }
      const [created] = await tx.insert(schema.ssoProviders).values(values).returning();
      return created!;
    });
    this.#configs.delete(row.id);
    await this.check(row.id);
    return (await this.#provider(row.id))!;
  }

  async remove(id: string): Promise<void> {
    await withSystem(this.#db, (tx) =>
      tx.delete(schema.ssoProviders).where(eq(schema.ssoProviders.id, id)),
    );
    this.#configs.delete(id);
  }

  /** Fetches the provider's discovery document, recording whether it worked. */
  async check(id: string): Promise<ProviderRow> {
    const provider = await this.#provider(id);
    if (!provider) throw new HttpError(404, 'Not Found');
    let error: string | null = null;
    try {
      this.#configs.delete(id);
      await this.#config(provider);
    } catch (err) {
      error = describeError(err);
    }
    await withSystem(this.#db, (tx) =>
      tx
        .update(schema.ssoProviders)
        .set({ lastCheckAt: new Date(), lastCheckError: error })
        .where(eq(schema.ssoProviders.id, id)),
    );
    return (await this.#provider(id))!;
  }

  // ------------------------------------------------------------ the sign-in flow

  /** Where to send the browser to sign in (or, with `linkUserId`, to connect an account). */
  async start(
    slug: string,
    options: { returnTo?: string | null | undefined; linkUserId?: string },
  ): Promise<URL> {
    const provider = await this.#bySlug(slug);
    if (!provider?.enabled) throw new SsoError('unknown_provider');
    const config = await this.#config(provider).catch((err: unknown) => {
      this.#log.warn({ err, provider: provider.slug }, 'identity provider discovery failed');
      throw new SsoError('provider_error');
    });
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const codeVerifier = oidc.randomPKCECodeVerifier();
    await withSystem(this.#db, async (tx) => {
      // Abandoned sign-ins expire; tidy them up as new ones begin.
      await tx.delete(schema.ssoStates).where(lt(schema.ssoStates.expiresAt, new Date()));
      await tx.insert(schema.ssoStates).values({
        stateHash: sha256(state),
        providerId: provider.id,
        codeVerifier,
        nonce,
        returnTo: safeReturnTo(options.returnTo),
        linkUserId: options.linkUserId ?? null,
        expiresAt: new Date(Date.now() + STATE_TTL_MS),
      });
    });
    return oidc.buildAuthorizationUrl(config, {
      redirect_uri: this.redirectUri(provider.slug),
      scope: provider.scopes,
      code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: 'S256',
      state,
      nonce,
      // Show the provider's account picker instead of reusing whoever is signed in there.
      ...(provider.selectAccount && { prompt: 'select_account' }),
    });
  }

  /**
   * Completes a sign-in from the provider's redirect. Returns the session to
   * set (none when an account was linked) and where to go.
   */
  async callback(
    slug: string,
    callbackUrl: URL,
    meta: RequestMeta,
    /** Who is signed in in the browser finishing this (a link must finish where it started). */
    signedInUserId: string | null = null,
  ): Promise<{ session: IssuedSession | null; returnTo: string; linked: boolean }> {
    const provider = await this.#bySlug(slug);
    if (!provider?.enabled) throw new SsoError('unknown_provider');
    const state = callbackUrl.searchParams.get('state');
    if (!state) throw new SsoError('expired');
    // Single use: the state row is deleted as it's read.
    const [pending] = await withSystem(this.#db, (tx) =>
      tx
        .delete(schema.ssoStates)
        .where(
          and(
            eq(schema.ssoStates.stateHash, sha256(state)),
            eq(schema.ssoStates.providerId, provider.id),
          ),
        )
        .returning(),
    );
    if (!pending || pending.expiresAt.getTime() < Date.now()) throw new SsoError('expired');
    // Connecting an account: only the person who asked, still signed in, may finish it.
    if (pending.linkUserId && pending.linkUserId !== signedInUserId) throw new SsoError('expired');
    try {
      if (callbackUrl.searchParams.get('error')) {
        throw new SsoError(
          callbackUrl.searchParams.get('error') === 'access_denied' ? 'denied' : 'provider_error',
        );
      }

      const config = await this.#config(provider);
      let tokens: Awaited<ReturnType<typeof oidc.authorizationCodeGrant>>;
      try {
        // Checks the code with PKCE, and the ID token's signature, issuer,
        // audience, expiry and nonce.
        tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
          pkceCodeVerifier: pending.codeVerifier,
          expectedState: state,
          expectedNonce: pending.nonce,
          idTokenExpected: true,
        });
      } catch (err) {
        this.#log.warn({ err, provider: provider.slug }, 'single sign-on code exchange failed');
        throw new SsoError('provider_error');
      }
      const idClaims = tokens.claims()!;
      // The ID token may leave out email, name or groups: ask the userinfo endpoint too.
      let claims: Record<string, unknown> = { ...idClaims };
      try {
        const info = await oidc.fetchUserInfo(config, tokens.access_token, idClaims.sub);
        claims = { ...info, ...idClaims };
      } catch {
        // Optional: the ID token alone will do.
      }

      const profile = {
        subject: idClaims.sub,
        email: typeof claims.email === 'string' ? claims.email.trim() : null,
        emailVerified: emailVerified(claims, provider.trustEmail),
        name:
          (typeof claims.name === 'string' && claims.name.trim()) ||
          [claims.given_name, claims.family_name]
            .filter((x) => typeof x === 'string')
            .join(' ')
            .trim() ||
          (typeof claims.preferred_username === 'string' ? claims.preferred_username : ''),
        groups: groupsFrom(claims[provider.groupsClaim]),
      };
      const idToken = tokens.id_token
        ? sealSecret(this.#appSecret, tokens.id_token, ID_TOKEN_PURPOSE)
        : null;

      if (pending.linkUserId) {
        await this.#link(provider, pending.linkUserId, profile, meta);
        return { session: null, returnTo: pending.returnTo, linked: true };
      }
      const userId = await this.#resolveUser(provider, profile, meta);
      let session: IssuedSession;
      try {
        session = await this.#identity.sessionForSso(userId, meta, {
          providerId: provider.id,
          idToken,
        });
      } catch {
        throw new SsoError('disabled');
      }
      return { session, returnTo: pending.returnTo, linked: false };
    } catch (err) {
      // A refusal (or a retry) should still lead back where this sign-in was going,
      // such as an app's approval page.
      if (err instanceof SsoError && !pending.linkUserId) err.returnTo = pending.returnTo;
      throw err;
    }
  }

  /** Where to send the browser to sign out at the provider too (null: not needed). */
  async endSessionUrl(session: { ssoProviderId: string | null; ssoIdToken: string | null }) {
    if (!session.ssoProviderId) return null;
    const provider = await this.#provider(session.ssoProviderId);
    if (!provider?.enabled || !provider.endSession) return null;
    try {
      const config = await this.#config(provider);
      if (!config.serverMetadata().end_session_endpoint) return null;
      const params: Record<string, string> = {
        post_logout_redirect_uri: new URL('/sign-in?signed_out=1', this.#publicUrl).toString(),
        client_id: provider.clientId,
      };
      if (session.ssoIdToken) {
        try {
          params.id_token_hint = openSecret(this.#appSecret, session.ssoIdToken, ID_TOKEN_PURPOSE);
        } catch {
          // A token sealed with an older secret: sign out without the hint.
        }
      }
      return oidc.buildEndSessionUrl(config, params).toString();
    } catch (err) {
      this.#log.warn(
        { err, provider: provider.slug },
        'could not build the provider sign-out link',
      );
      return null;
    }
  }

  // ------------------------------------------------------------ connected accounts

  hasPassword(userId: string) {
    return this.#identity.hasPassword(userId);
  }

  async identitiesOf(userId: string) {
    return withSystem(this.#db, (tx) =>
      tx
        .select({
          id: schema.userIdentities.id,
          providerId: schema.userIdentities.providerId,
          providerName: schema.ssoProviders.name,
          providerSlug: schema.ssoProviders.slug,
          email: schema.userIdentities.email,
          createdAt: schema.userIdentities.createdAt,
          lastSignInAt: schema.userIdentities.lastSignInAt,
        })
        .from(schema.userIdentities)
        .innerJoin(
          schema.ssoProviders,
          eq(schema.ssoProviders.id, schema.userIdentities.providerId),
        )
        .where(eq(schema.userIdentities.userId, userId)),
    );
  }

  /**
   * Disconnects a provider account. People may not remove their last way to
   * sign in (`selfService`); administrators may.
   */
  async unlink(userId: string, identityId: string, options: { selfService: boolean }) {
    const mine = await this.identitiesOf(userId);
    const target = mine.find((i) => i.id === identityId);
    if (!target) throw new HttpError(404, 'Not Found');
    // A password or a directory account (CLOUD-16) are other ways in.
    const directoryAccounts = await withSystem(this.#db, (tx) =>
      tx
        .select({ id: schema.directoryAccounts.id })
        .from(schema.directoryAccounts)
        .where(eq(schema.directoryAccounts.userId, userId)),
    );
    if (
      options.selfService &&
      mine.length === 1 &&
      directoryAccounts.length === 0 &&
      !(await this.#identity.hasPassword(userId))
    ) {
      throw new HttpError(409, 'This is your only way to sign in. Set a password first.');
    }
    await withSystem(this.#db, async (tx) => {
      await tx.delete(schema.userIdentities).where(eq(schema.userIdentities.id, identityId));
      // Group memberships that came from this provider go with it.
      const from = await tx
        .delete(schema.ssoGroupMemberships)
        .where(
          and(
            eq(schema.ssoGroupMemberships.userId, userId),
            eq(schema.ssoGroupMemberships.providerId, target.providerId),
          ),
        )
        .returning({ groupId: schema.ssoGroupMemberships.groupId });
      if (from.length) {
        await tx.delete(schema.groupMembers).where(
          and(
            eq(schema.groupMembers.userId, userId),
            inArray(
              schema.groupMembers.groupId,
              from.map((f) => f.groupId),
            ),
          ),
        );
      }
    });
  }

  /** Records an administrator's change to sign-in settings (ADR-0018 audit log). */
  async recordAdmin(actorId: string, action: string, name: string, ip: string | null) {
    await withSystem(this.#db, (tx) =>
      tx.insert(schema.auditEvents).values({
        action,
        actorUserId: actorId,
        resourceType: 'identity.sso_provider',
        details: { name },
        ip,
      }),
    );
  }

  // ------------------------------------------------------------ internals

  async #link(
    provider: ProviderRow,
    userId: string,
    profile: Profile,
    meta: RequestMeta,
  ): Promise<void> {
    await withSystem(this.#db, async (tx) => {
      const [taken] = await tx
        .select()
        .from(schema.userIdentities)
        .where(
          and(
            eq(schema.userIdentities.providerId, provider.id),
            eq(schema.userIdentities.subject, profile.subject),
          ),
        );
      if (taken && taken.userId !== userId) throw new SsoError('already_linked');
      if (!taken) {
        await tx
          .delete(schema.userIdentities)
          .where(
            and(
              eq(schema.userIdentities.userId, userId),
              eq(schema.userIdentities.providerId, provider.id),
            ),
          );
        await tx.insert(schema.userIdentities).values({
          userId,
          providerId: provider.id,
          subject: profile.subject,
          email: profile.email,
        });
      }
      await this.#audit(tx, 'user.identity.linked', userId, provider, meta);
    });
  }

  /** Finds (or, when allowed, creates or links) the account this provider identity signs in to. */
  async #resolveUser(provider: ProviderRow, profile: Profile, meta: RequestMeta): Promise<string> {
    return withSystem(this.#db, async (tx) => {
      const [known] = await tx
        .select()
        .from(schema.userIdentities)
        .where(
          and(
            eq(schema.userIdentities.providerId, provider.id),
            eq(schema.userIdentities.subject, profile.subject),
          ),
        );
      let userId = known?.userId;
      let identityId = known?.id;

      if (!userId) {
        // A first sign-in: the provider must vouch for the email address.
        if (!profile.email) throw new SsoError('no_email');
        if (!profile.emailVerified) throw new SsoError('email_not_verified');
        const domain = profile.email.split('@')[1]?.toLowerCase() ?? '';
        if (provider.allowedDomains.length && !provider.allowedDomains.includes(domain))
          throw new SsoError('domain_not_allowed');
        const [existing] = await tx
          .select()
          .from(schema.users)
          .where(sql`lower(${schema.users.email}) = ${profile.email.toLowerCase()}`);
        if (existing) {
          if (!provider.linkByEmail) throw new SsoError('account_exists');
          userId = existing.id;
          await this.#audit(tx, 'user.identity.linked', userId, provider, meta, { byEmail: true });
        } else {
          if (!provider.autoCreate) throw new SsoError('no_account');
          const created = await this.#identity.createExternalUser(tx, {
            email: profile.email,
            displayName: profile.name || profile.email.split('@')[0]!,
            isAdmin: false,
          });
          userId = created.id;
          await this.#audit(tx, 'user.created', userId, provider, meta, { via: 'sso' });
        }
        const [identity] = await tx
          .insert(schema.userIdentities)
          .values({
            userId,
            providerId: provider.id,
            subject: profile.subject,
            email: profile.email,
          })
          .returning();
        identityId = identity!.id;
      }

      const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, userId));
      if (!user || user.status !== 'active') throw new SsoError('disabled');
      await tx
        .update(schema.userIdentities)
        .set({ lastSignInAt: new Date(), ...(profile.email && { email: profile.email }) })
        .where(eq(schema.userIdentities.id, identityId!));
      await this.#syncGroups(tx, provider, userId, profile.groups);
      await this.#syncAdmin(tx, provider, userId, identityId!, profile.groups);
      return userId;
    });
  }

  /** Keeps Keepbox groups in step with the provider's, touching only memberships it added. */
  async #syncGroups(tx: Tx, provider: ProviderRow, userId: string, groups: string[]) {
    if (provider.groupSync === 'off') return;
    const wanted = new Set(groups.map((g) => g.toLowerCase()));
    if (provider.groupSync === 'create') {
      for (const name of groups) {
        await tx
          .insert(schema.groups)
          .values({ name, description: `From ${provider.name}` })
          .onConflictDoNothing();
      }
    }
    const matching = groups.length
      ? await tx
          .select({ id: schema.groups.id, name: schema.groups.name })
          .from(schema.groups)
          .where(inArray(sql`lower(${schema.groups.name})`, [...wanted]))
      : [];
    const keep = new Set(matching.map((g) => g.id));
    for (const g of matching) {
      const [member] = await tx
        .select()
        .from(schema.groupMembers)
        .where(and(eq(schema.groupMembers.groupId, g.id), eq(schema.groupMembers.userId, userId)));
      if (!member) {
        await tx.insert(schema.groupMembers).values({ groupId: g.id, userId });
        await tx
          .insert(schema.ssoGroupMemberships)
          .values({ userId, groupId: g.id, providerId: provider.id })
          .onConflictDoNothing();
      }
    }
    // Memberships the provider gave earlier and no longer lists.
    const earlier = await tx
      .select()
      .from(schema.ssoGroupMemberships)
      .where(
        and(
          eq(schema.ssoGroupMemberships.userId, userId),
          eq(schema.ssoGroupMemberships.providerId, provider.id),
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
        .delete(schema.ssoGroupMemberships)
        .where(
          and(
            eq(schema.ssoGroupMemberships.userId, userId),
            eq(schema.ssoGroupMemberships.groupId, e.groupId),
            eq(schema.ssoGroupMemberships.providerId, provider.id),
          ),
        );
    }
  }

  /**
   * Members of the provider's admin group are administrators. Leaving that
   * group removes the rights only if they came from it, never ones an
   * administrator granted in Keepbox.
   */
  async #syncAdmin(
    tx: Tx,
    provider: ProviderRow,
    userId: string,
    identityId: string,
    groups: string[],
  ) {
    if (!provider.adminGroup) return;
    const inGroup = groups.some((g) => g.toLowerCase() === provider.adminGroup!.toLowerCase());
    const [identity] = await tx
      .select()
      .from(schema.userIdentities)
      .where(eq(schema.userIdentities.id, identityId));
    const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, userId));
    if (!identity || !user) return;
    if (inGroup && !user.isAdmin) {
      await tx.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, userId));
      await tx
        .update(schema.userIdentities)
        .set({ adminFromProvider: true })
        .where(eq(schema.userIdentities.id, identityId));
    } else if (!inGroup && user.isAdmin && identity.adminFromProvider) {
      await tx.update(schema.users).set({ isAdmin: false }).where(eq(schema.users.id, userId));
      await tx
        .update(schema.userIdentities)
        .set({ adminFromProvider: false })
        .where(eq(schema.userIdentities.id, identityId));
    }
  }

  async #audit(
    tx: Tx,
    action: string,
    userId: string,
    provider: ProviderRow,
    meta: RequestMeta,
    details: Record<string, unknown> = {},
  ) {
    await tx.insert(schema.auditEvents).values({
      action,
      actorUserId: userId,
      resourceType: 'identity.user',
      resourceId: userId,
      details: { provider: provider.name, ...details },
      ip: meta.ip,
    });
  }

  async #provider(id: string) {
    const [row] = await withSystem(this.#db, (tx) =>
      tx.select().from(schema.ssoProviders).where(eq(schema.ssoProviders.id, id)),
    );
    return row;
  }

  async #bySlug(slug: string) {
    const [row] = await withSystem(this.#db, (tx) =>
      tx.select().from(schema.ssoProviders).where(eq(schema.ssoProviders.slug, slug)),
    );
    return row;
  }

  #checkIssuer(value: string): string {
    let url: URL;
    try {
      url = new URL(value.trim());
    } catch {
      throw new HttpError(400, 'The issuer must be a URL');
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && this.#allowHttp))
      throw new HttpError(400, 'The issuer must use https');
    return url.toString().replace(/\/$/, '');
  }

  async #config(provider: ProviderRow): Promise<oidc.Configuration> {
    const key = `${provider.issuer}|${provider.clientId}|${provider.clientSecret ?? ''}`;
    const cached = this.#configs.get(provider.id);
    if (cached && cached.key === key && Date.now() - cached.at < DISCOVERY_TTL_MS)
      return cached.config;
    const secret = provider.clientSecret
      ? openSecret(this.#appSecret, provider.clientSecret, SECRET_PURPOSE)
      : undefined;
    const config = await oidc.discovery(
      new URL(provider.issuer),
      provider.clientId,
      undefined,
      secret ? oidc.ClientSecretPost(secret) : oidc.None(),
      {
        timeout: 10,
        ...(new URL(provider.issuer).protocol === 'http:' && {
          execute: [oidc.allowInsecureRequests],
        }),
      },
    );
    this.#configs.set(provider.id, { at: Date.now(), key, config });
    return config;
  }
}

interface Profile {
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string;
  groups: string[];
}

/** Group names from a claim: a list, or a space/comma-separated string; paths reduced to names. */
function groupsFrom(value: unknown): string[] {
  const list = Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : typeof value === 'string'
      ? value.split(/[\s,]+/)
      : [];
  return [
    ...new Set(list.map((g) => g.replace(/^\/+/, '').split('/').pop()!.trim()).filter(Boolean)),
  ].slice(0, 200);
}

function describeError(err: unknown): string {
  const e = err as { message?: string; cause?: { message?: string } };
  return (
    e.cause?.message
      ? `${e.message ?? 'Error'}: ${e.cause.message}`
      : (e.message ?? 'Unknown error')
  ).slice(0, 300);
}
