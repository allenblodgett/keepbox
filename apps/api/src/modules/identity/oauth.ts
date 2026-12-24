import { createHash, timingSafeEqual } from 'node:crypto';
import { SCOPE_NAMES, SCOPES, type Scope } from '@keepbox/contracts';
import { schema, withSystem, type Database, type Tx } from '@keepbox/db';
import { and, desc, eq, inArray, isNull, ne } from 'drizzle-orm';
import { HttpError } from '../../http-error.ts';
import { randomToken, sha256 } from './crypto.ts';

/**
 * Keepbox as an OAuth 2.1 authorization server (CLOUD-56, ADR-0037), for
 * third-party apps and MCP clients. Access tokens are sessions of kind
 * `oauth` with scopes, so the auth hook, scope table and revocation work as
 * for access tokens (ADR-0035).
 */

export const ACCESS_PREFIX = 'cloud_oat_';
export const REFRESH_PREFIX = 'cloud_ort_';
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_MS = 90 * 86_400_000;
const CODE_TTL_MS = 60_000;
/** Administration stays with people and their own tokens. */
export const OAUTH_SCOPES: Scope[] = SCOPE_NAMES.filter((s) => s !== 'admin');

/** RFC 6749 §5.2 errors, returned as JSON by the token endpoint. */
export class OAuthError extends Error {
  override name = 'OAuthError';
  readonly code: string;
  readonly status: number;
  constructor(code: string, description: string, status = 400) {
    super(description);
    this.code = code;
    this.status = status;
  }
}

export interface AuthorizeParams {
  response_type?: string | undefined;
  client_id?: string | undefined;
  redirect_uri?: string | undefined;
  scope?: string | undefined;
  state?: string | undefined;
  code_challenge?: string | undefined;
  code_challenge_method?: string | undefined;
  resource?: string | undefined;
}

export type ClientRow = typeof schema.oauthClients.$inferSelect;

const isLoopback = (url: URL) =>
  url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

/** https anywhere, http only on this machine, or an app's own scheme (com.example.app:/cb). */
export function checkRedirectUri(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OAuthError('invalid_redirect_uri', `“${raw}” isn’t a full address`);
  }
  if (url.hash)
    throw new OAuthError('invalid_redirect_uri', 'Redirect addresses can’t have a #fragment');
  const scheme = url.protocol.slice(0, -1);
  const ok =
    url.protocol === 'https:' ||
    isLoopback(url) ||
    (/^[a-z][a-z0-9+.-]*$/.test(scheme) &&
      scheme.includes('.') &&
      !['javascript', 'data', 'file', 'blob', 'vbscript'].includes(scheme));
  if (!ok)
    throw new OAuthError(
      'invalid_redirect_uri',
      'Redirect addresses must use https, http://localhost, or the app’s own scheme',
    );
  return raw;
}

/** Exact match, except loopback addresses may use any port (RFC 8252 §7.3). */
function redirectMatches(registered: string[], given: string): boolean {
  if (registered.includes(given)) return true;
  let g: URL;
  try {
    g = new URL(given);
  } catch {
    return false;
  }
  if (!isLoopback(g)) return false;
  return registered.some((r) => {
    const u = new URL(r);
    return (
      isLoopback(u) &&
      u.hostname === g.hostname &&
      u.pathname === g.pathname &&
      u.search === g.search
    );
  });
}

const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
const sameSecret = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export class OAuthService {
  readonly #db: Database;
  readonly #publicUrl: string;

  constructor(db: Database, publicUrl: string) {
    this.#db = db;
    this.#publicUrl = publicUrl.replace(/\/$/, '');
  }

  get issuer() {
    return this.#publicUrl;
  }
  get mcpResource() {
    return `${this.#publicUrl}/mcp`;
  }

  /** RFC 8414 authorization server metadata. */
  metadata(dynamicRegistration: boolean) {
    const api = `${this.#publicUrl}/api/v1/oauth`;
    return {
      issuer: this.#publicUrl,
      authorization_endpoint: `${this.#publicUrl}/oauth/authorize`,
      token_endpoint: `${api}/token`,
      revocation_endpoint: `${api}/revoke`,
      ...(dynamicRegistration && { registration_endpoint: `${api}/register` }),
      scopes_supported: OAUTH_SCOPES,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
      revocation_endpoint_auth_methods_supported: [
        'none',
        'client_secret_basic',
        'client_secret_post',
      ],
      authorization_response_iss_parameter_supported: true,
      service_documentation: `${this.#publicUrl}/api/docs`,
    };
  }

  /** RFC 8707: the API (null) or the MCP server; anything else is refused. */
  resourceOf(raw: string | undefined): string | null {
    if (!raw) return null;
    const r = raw.replace(/\/$/, '');
    if (
      r === this.#publicUrl ||
      r === `${this.#publicUrl}/api/v1` ||
      r === `${this.#publicUrl}/api`
    )
      return null;
    if (r === this.mcpResource) return this.mcpResource;
    throw new OAuthError('invalid_target', `This server doesn’t serve “${raw}”`);
  }

  // ---- clients ------------------------------------------------------------------------

  /** RFC 7591 dynamic registration (MCP clients). */
  async register(body: Record<string, unknown>) {
    const [inst] = await withSystem(this.#db, (tx) =>
      tx.select({ on: schema.instance.oauthDynamicRegistration }).from(schema.instance),
    );
    if (inst && !inst.on)
      throw new OAuthError(
        'access_denied',
        'This server doesn’t let apps register themselves',
        403,
      );
    const uris = body.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      uris.length > 10 ||
      uris.some((u) => typeof u !== 'string')
    )
      throw new OAuthError('invalid_redirect_uri', 'redirect_uris must list 1–10 addresses');
    const method = (body.token_endpoint_auth_method as string | undefined) ?? 'client_secret_basic';
    if (!['none', 'client_secret_basic', 'client_secret_post'].includes(method))
      throw new OAuthError(
        'invalid_client_metadata',
        `Unsupported token_endpoint_auth_method “${method}”`,
      );
    const grantTypes = (body.grant_types as string[] | undefined) ?? ['authorization_code'];
    if (
      !Array.isArray(grantTypes) ||
      grantTypes.some((g) => !['authorization_code', 'refresh_token'].includes(g))
    )
      throw new OAuthError(
        'invalid_client_metadata',
        'Only authorization_code and refresh_token are supported',
      );
    const text = (v: unknown, max: number) =>
      typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
    const httpsOrNull = (v: unknown) => {
      const s = text(v, 500);
      return s && /^https:\/\//.test(s) ? s : null;
    };
    const created = await this.#createClient({
      name: text(body.client_name, 100) ?? 'Unnamed app',
      redirectUris: (uris as string[]).map(checkRedirectUri),
      confidential: method !== 'none',
      clientUri: httpsOrNull(body.client_uri),
      logoUri: httpsOrNull(body.logo_uri),
      registration: 'dynamic',
      createdBy: null,
    });
    return {
      client_id: created.client.clientId,
      ...(created.secret && { client_secret: created.secret, client_secret_expires_at: 0 }),
      client_id_issued_at: Math.floor(created.client.createdAt.getTime() / 1000),
      client_name: created.client.name,
      redirect_uris: created.client.redirectUris,
      token_endpoint_auth_method: method,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      ...(created.client.clientUri && { client_uri: created.client.clientUri }),
      ...(created.client.logoUri && { logo_uri: created.client.logoUri }),
    };
  }

  async createAdminClient(
    adminId: string,
    input: {
      name: string;
      redirectUris: string[];
      confidential: boolean;
      clientUri: string | null;
    },
  ) {
    let uris: string[];
    try {
      uris = input.redirectUris.map(checkRedirectUri);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    return this.#createClient({
      name: input.name.trim().slice(0, 100),
      redirectUris: uris,
      confidential: input.confidential,
      clientUri: input.clientUri,
      logoUri: null,
      registration: 'admin',
      createdBy: adminId,
    });
  }

  async #createClient(values: {
    name: string;
    redirectUris: string[];
    confidential: boolean;
    clientUri: string | null;
    logoUri: string | null;
    registration: 'admin' | 'dynamic' | 'extension';
    createdBy: string | null;
  }) {
    const secret = values.confidential ? `cloud_cs_${randomToken()}` : null;
    const [client] = await withSystem(this.#db, async (tx) => {
      const rows = await tx
        .insert(schema.oauthClients)
        .values({
          clientId: `cloud_app_${randomToken().slice(0, 24)}`,
          name: values.name,
          redirectUris: values.redirectUris,
          secretHash: secret ? sha256(secret) : null,
          clientUri: values.clientUri,
          logoUri: values.logoUri,
          registration: values.registration,
          createdBy: values.createdBy,
        })
        .returning();
      if (values.createdBy)
        await tx.insert(schema.auditEvents).values({
          action: 'oauth.client.created',
          actorUserId: values.createdBy,
          resourceType: 'identity.oauth_client',
          resourceId: rows[0]!.id,
          details: { name: values.name },
        });
      return rows;
    });
    return { client: client!, secret };
  }

  /** An installed extension's client (CLOUD-55): no redirects, no secret; people approve it in the app. */
  async createExtensionClient(adminId: string, name: string, clientUri: string | null) {
    const { client } = await this.#createClient({
      name,
      redirectUris: [],
      confidential: false,
      clientUri,
      logoUri: null,
      registration: 'extension',
      createdBy: adminId,
    });
    return client;
  }

  /** Ends everyone's approvals of a client (an extension asking for more, CLOUD-55). */
  async revokeClientGrants(clientId: string, reason: string) {
    await withSystem(this.#db, (tx) =>
      this.#revokeGrants(tx, eq(schema.oauthGrants.clientId, clientId), reason),
    );
  }

  /** The person approves an extension (in the app, not the consent page). */
  async createGrant(userId: string, client: ClientRow, scopes: string[]) {
    return withSystem(this.#db, async (tx) => {
      const [grant] = await tx
        .insert(schema.oauthGrants)
        .values({ clientId: client.id, userId, scopes, resource: null })
        .returning();
      await tx.insert(schema.auditEvents).values({
        action: 'oauth.grant.created',
        actorUserId: userId,
        resourceType: 'identity.oauth_client',
        resourceId: client.id,
        details: { name: client.name, scopes },
      });
      return grant!;
    });
  }

  /** A live grant of this client for this person that covers `scopes`. */
  async findGrant(userId: string, clientId: string, scopes: string[]) {
    const grants = await withSystem(this.#db, (tx) =>
      tx
        .select()
        .from(schema.oauthGrants)
        .where(
          and(
            eq(schema.oauthGrants.userId, userId),
            eq(schema.oauthGrants.clientId, clientId),
            isNull(schema.oauthGrants.revokedAt),
          ),
        )
        .orderBy(desc(schema.oauthGrants.createdAt)),
    );
    return grants.find((g) => scopes.every((s) => g.scopes.includes(s)));
  }

  /** A short-lived access token for a grant, without a refresh token (the host asks again). */
  async issueAccessToken(client: ClientRow, grant: typeof schema.oauthGrants.$inferSelect) {
    const access = `${ACCESS_PREFIX}${randomToken()}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ACCESS_TTL_S * 1000);
    await withSystem(this.#db, async (tx) => {
      await tx.insert(schema.sessions).values({
        userId: grant.userId,
        tokenHash: sha256(access),
        aal: 1,
        kind: 'oauth',
        scopes: grant.scopes,
        clientName: client.name,
        oauthGrantId: grant.id,
        resource: null,
        authenticatedAt: now,
        idleExpiresAt: expiresAt,
        expiresAt,
      });
      await tx
        .update(schema.oauthGrants)
        .set({ lastUsedAt: now })
        .where(eq(schema.oauthGrants.id, grant.id));
    });
    return { accessToken: access, expiresAt: expiresAt.toISOString(), scopes: grant.scopes };
  }

  async listClients() {
    return withSystem(this.#db, async (tx) => {
      // Extensions' clients are managed with the extension (CLOUD-55).
      const clients = await tx
        .select()
        .from(schema.oauthClients)
        .where(ne(schema.oauthClients.registration, 'extension'))
        .orderBy(desc(schema.oauthClients.createdAt));
      const grants = await tx
        .select({ clientId: schema.oauthGrants.clientId })
        .from(schema.oauthGrants)
        .where(isNull(schema.oauthGrants.revokedAt));
      const count = new Map<string, number>();
      for (const g of grants) count.set(g.clientId, (count.get(g.clientId) ?? 0) + 1);
      return clients.map((c) => ({ ...c, activeGrants: count.get(c.id) ?? 0 }));
    });
  }

  async setClientDisabled(adminId: string, id: string, disabled: boolean) {
    await withSystem(this.#db, async (tx) => {
      const rows = await tx
        .update(schema.oauthClients)
        .set({ disabled })
        .where(eq(schema.oauthClients.id, id))
        .returning({ id: schema.oauthClients.id });
      if (rows.length === 0) throw new HttpError(404, 'Not Found');
      // Turning an app off ends its access right away.
      if (disabled)
        await this.#revokeGrants(tx, eq(schema.oauthGrants.clientId, id), 'client_disabled');
      await tx.insert(schema.auditEvents).values({
        action: disabled ? 'oauth.client.disabled' : 'oauth.client.enabled',
        actorUserId: adminId,
        resourceType: 'identity.oauth_client',
        resourceId: id,
        details: {},
      });
    });
  }

  async deleteClient(adminId: string, id: string) {
    await withSystem(this.#db, async (tx) => {
      // Grants (and their tokens) go with it.
      await tx
        .delete(schema.sessions)
        .where(
          inArray(
            schema.sessions.oauthGrantId,
            tx
              .select({ id: schema.oauthGrants.id })
              .from(schema.oauthGrants)
              .where(eq(schema.oauthGrants.clientId, id)),
          ),
        );
      const rows = await tx
        .delete(schema.oauthClients)
        .where(eq(schema.oauthClients.id, id))
        .returning();
      if (rows.length === 0) throw new HttpError(404, 'Not Found');
      await tx.insert(schema.auditEvents).values({
        action: 'oauth.client.deleted',
        actorUserId: adminId,
        resourceType: 'identity.oauth_client',
        resourceId: id,
        details: { name: rows[0]!.name },
      });
    });
  }

  // ---- authorization ------------------------------------------------------------------

  /**
   * Checks an authorization request for the consent screen. Problems with
   * the client or redirect address are shown to the person (never redirected,
   * RFC 6749 §4.1.2.1); anything else goes back to the app as an error.
   */
  async describe(params: AuthorizeParams) {
    const client = await this.#client(params.client_id);
    if (!client || client.disabled)
      throw new HttpError(400, 'This app isn’t registered here, or has been turned off');
    if (!params.redirect_uri || !redirectMatches(client.redirectUris, params.redirect_uri))
      throw new HttpError(400, 'This app asked to return to an address it didn’t register');
    const fail = (error: string, description: string) => ({
      client,
      scopes: null,
      resource: null,
      redirectError: this.#redirect(params.redirect_uri!, {
        error,
        error_description: description,
        state: params.state,
      }),
    });
    if (params.response_type !== 'code')
      return fail('unsupported_response_type', 'Only response_type=code is supported');
    if (
      !params.code_challenge ||
      params.code_challenge_method !== 'S256' ||
      !/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge)
    )
      return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    let resource: string | null;
    try {
      resource = this.resourceOf(params.resource);
    } catch (err) {
      return fail('invalid_target', (err as Error).message);
    }
    const asked = params.scope?.trim() ? params.scope.trim().split(/\s+/) : OAUTH_SCOPES;
    const unknown = asked.filter((s) => !OAUTH_SCOPES.includes(s as Scope));
    if (unknown.length)
      return fail('invalid_scope', `Unknown or unavailable scopes: ${unknown.join(' ')}`);
    return { client, scopes: [...new Set(asked)] as Scope[], resource, redirectError: null };
  }

  /** The person answered on the consent screen: where to send the browser next. */
  async decide(
    userId: string,
    params: AuthorizeParams,
    approve: boolean,
    chosen: string[] | undefined,
  ) {
    const d = await this.describe(params);
    if (d.redirectError) return d.redirectError;
    if (!approve)
      return this.#redirect(params.redirect_uri!, {
        error: 'access_denied',
        error_description: 'The person didn’t allow access',
        state: params.state,
      });
    // People may narrow what was asked for, never widen it.
    const scopes = chosen ? d.scopes!.filter((s) => chosen.includes(s)) : d.scopes!;
    if (scopes.length === 0)
      throw new HttpError(400, 'Allow at least one kind of access, or choose Don’t allow');
    const code = randomToken();
    await withSystem(this.#db, async (tx) => {
      const [grant] = await tx
        .insert(schema.oauthGrants)
        .values({ clientId: d.client.id, userId, scopes, resource: d.resource! })
        .returning();
      await tx.insert(schema.oauthCodes).values({
        codeHash: sha256(code),
        grantId: grant!.id,
        redirectUri: params.redirect_uri!,
        codeChallenge: params.code_challenge!,
        expiresAt: new Date(Date.now() + CODE_TTL_MS),
      });
      await tx.insert(schema.auditEvents).values({
        action: 'oauth.grant.created',
        actorUserId: userId,
        resourceType: 'identity.oauth_client',
        resourceId: d.client.id,
        details: { name: d.client.name, scopes, resource: d.resource },
      });
    });
    return this.#redirect(params.redirect_uri!, { code, state: params.state });
  }

  #redirect(uri: string, values: Record<string, string | undefined>) {
    const url = new URL(uri);
    for (const [k, v] of Object.entries({ ...values, iss: this.#publicUrl }))
      if (v !== undefined) url.searchParams.set(k, v);
    return url.toString();
  }

  // ---- token endpoint -----------------------------------------------------------------

  async token(form: Record<string, string>, basic: { id: string; secret: string } | null) {
    const client = await this.#authenticateClient(form, basic);
    if (form.grant_type === 'authorization_code') return this.#exchangeCode(client, form);
    if (form.grant_type === 'refresh_token') return this.#refresh(client, form);
    throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
  }

  async #authenticateClient(
    form: Record<string, string>,
    basic: { id: string; secret: string } | null,
  ) {
    const id = basic?.id ?? form.client_id;
    const secret = basic?.secret ?? form.client_secret;
    const client = await this.#client(id);
    if (!client || client.disabled) throw new OAuthError('invalid_client', 'Unknown client', 401);
    if (client.secretHash) {
      if (!secret || !sameSecret(sha256(secret), client.secretHash))
        throw new OAuthError('invalid_client', 'Client authentication failed', 401);
    }
    return client;
  }

  /**
   * Replays end the grant. That happens in its own transaction: the error
   * that follows would otherwise roll the revocation back.
   */
  async #revokeOnTheft<T extends object>(
    result: T | { theft: string; reason: string },
  ): Promise<T> {
    if ('theft' in result) {
      await withSystem(this.#db, (tx) =>
        this.#revokeGrants(tx, eq(schema.oauthGrants.id, result.theft), result.reason),
      );
      throw new OAuthError(
        'invalid_grant',
        result.reason === 'code_reused'
          ? 'This authorization code was already used'
          : 'This refresh token was already used',
      );
    }
    return result;
  }

  async #exchangeCode(client: ClientRow, form: Record<string, string>) {
    if (!form.code || !form.code_verifier || !form.redirect_uri)
      throw new OAuthError('invalid_request', 'code, code_verifier and redirect_uri are required');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(form.code_verifier))
      throw new OAuthError('invalid_request', 'code_verifier must be 43–128 unreserved characters');
    const result = await withSystem(this.#db, async (tx) => {
      const [row] = await tx
        .select({ code: schema.oauthCodes, grant: schema.oauthGrants })
        .from(schema.oauthCodes)
        .innerJoin(schema.oauthGrants, eq(schema.oauthGrants.id, schema.oauthCodes.grantId))
        .where(eq(schema.oauthCodes.codeHash, sha256(form.code!)))
        .for('update');
      if (!row || row.grant.clientId !== client.id)
        throw new OAuthError('invalid_grant', 'Unknown authorization code');
      // A code used twice was probably stolen: end everything it produced (RFC 6749 §4.1.2).
      if (row.code.usedAt) return { theft: row.grant.id, reason: 'code_reused' };
      if (row.code.expiresAt.getTime() < Date.now())
        throw new OAuthError('invalid_grant', 'This authorization code expired');
      if (row.code.redirectUri !== form.redirect_uri)
        throw new OAuthError('invalid_grant', 'redirect_uri doesn’t match');
      if (!sameSecret(s256(form.code_verifier!), row.code.codeChallenge))
        throw new OAuthError('invalid_grant', 'code_verifier doesn’t match the code_challenge');
      if (row.grant.revokedAt) throw new OAuthError('invalid_grant', 'Access was withdrawn');
      if (form.resource !== undefined && this.resourceOf(form.resource) !== row.grant.resource)
        throw new OAuthError('invalid_target', 'resource doesn’t match the authorization');
      await tx
        .update(schema.oauthCodes)
        .set({ usedAt: new Date() })
        .where(eq(schema.oauthCodes.id, row.code.id));
      return this.#issue(tx, client, row.grant);
    });
    return this.#revokeOnTheft(result);
  }

  async #refresh(client: ClientRow, form: Record<string, string>) {
    if (!form.refresh_token) throw new OAuthError('invalid_request', 'refresh_token is required');
    const result = await withSystem(this.#db, async (tx) => {
      const [row] = await tx
        .select({ token: schema.oauthRefreshTokens, grant: schema.oauthGrants })
        .from(schema.oauthRefreshTokens)
        .innerJoin(schema.oauthGrants, eq(schema.oauthGrants.id, schema.oauthRefreshTokens.grantId))
        .where(eq(schema.oauthRefreshTokens.tokenHash, sha256(form.refresh_token!)))
        .for('update');
      if (!row || row.grant.clientId !== client.id)
        throw new OAuthError('invalid_grant', 'Unknown refresh token');
      if (row.grant.revokedAt) throw new OAuthError('invalid_grant', 'Access was withdrawn');
      // Replaying a rotated refresh token means two parties hold it: end the grant.
      if (row.token.usedAt) return { theft: row.grant.id, reason: 'refresh_reused' };
      if (row.token.expiresAt.getTime() < Date.now())
        throw new OAuthError('invalid_grant', 'This refresh token expired');
      const [user] = await tx
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, row.grant.userId));
      if (!user || user.status !== 'active')
        throw new OAuthError('invalid_grant', 'This account can’t sign in');
      // A narrower scope may be asked for; never a wider one.
      let scopes = row.grant.scopes;
      if (form.scope) {
        const asked = form.scope.split(/\s+/);
        if (asked.some((s) => !row.grant.scopes.includes(s)))
          throw new OAuthError('invalid_scope', 'A refresh can’t widen access');
        scopes = asked;
      }
      if (form.resource !== undefined && this.resourceOf(form.resource) !== row.grant.resource)
        throw new OAuthError('invalid_target', 'resource doesn’t match the authorization');
      await tx
        .update(schema.oauthRefreshTokens)
        .set({ usedAt: new Date() })
        .where(eq(schema.oauthRefreshTokens.id, row.token.id));
      return this.#issue(tx, client, { ...row.grant, scopes });
    });
    return this.#revokeOnTheft(result);
  }

  async #issue(tx: Tx, client: ClientRow, grant: typeof schema.oauthGrants.$inferSelect) {
    const access = `${ACCESS_PREFIX}${randomToken()}`;
    const refresh = `${REFRESH_PREFIX}${randomToken()}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ACCESS_TTL_S * 1000);
    await tx.insert(schema.sessions).values({
      userId: grant.userId,
      tokenHash: sha256(access),
      aal: 1,
      kind: 'oauth',
      scopes: grant.scopes,
      clientName: client.name,
      oauthGrantId: grant.id,
      resource: grant.resource,
      authenticatedAt: now,
      idleExpiresAt: expiresAt,
      expiresAt,
    });
    await tx.insert(schema.oauthRefreshTokens).values({
      tokenHash: sha256(refresh),
      grantId: grant.id,
      expiresAt: new Date(now.getTime() + REFRESH_TTL_MS),
    });
    await tx
      .update(schema.oauthGrants)
      .set({ lastUsedAt: now })
      .where(eq(schema.oauthGrants.id, grant.id));
    await tx
      .update(schema.oauthClients)
      .set({ lastUsedAt: now })
      .where(eq(schema.oauthClients.id, client.id));
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh,
      scope: grant.scopes.join(' '),
    };
  }

  /** RFC 7009: always "ok", whatever the token was. A refresh token ends the whole grant. */
  async revokeToken(form: Record<string, string>, basic: { id: string; secret: string } | null) {
    const client = await this.#authenticateClient(form, basic);
    const token = form.token ?? '';
    await withSystem(this.#db, async (tx) => {
      if (token.startsWith(REFRESH_PREFIX)) {
        const [row] = await tx
          .select({
            grantId: schema.oauthRefreshTokens.grantId,
            clientId: schema.oauthGrants.clientId,
          })
          .from(schema.oauthRefreshTokens)
          .innerJoin(
            schema.oauthGrants,
            eq(schema.oauthGrants.id, schema.oauthRefreshTokens.grantId),
          )
          .where(eq(schema.oauthRefreshTokens.tokenHash, sha256(token)));
        if (row?.clientId === client.id)
          await this.#revokeGrants(tx, eq(schema.oauthGrants.id, row.grantId), 'client_revoked');
      } else if (token.startsWith(ACCESS_PREFIX)) {
        const [row] = await tx
          .select({ id: schema.sessions.id, clientId: schema.oauthGrants.clientId })
          .from(schema.sessions)
          .innerJoin(schema.oauthGrants, eq(schema.oauthGrants.id, schema.sessions.oauthGrantId))
          .where(eq(schema.sessions.tokenHash, sha256(token)));
        if (row?.clientId === client.id)
          await tx
            .update(schema.sessions)
            .set({ revokedAt: new Date(), revokeReason: 'client_revoked' })
            .where(eq(schema.sessions.id, row.id));
      }
    });
  }

  // ---- people's connected apps --------------------------------------------------------

  async grantsOf(userId: string) {
    return withSystem(this.#db, (tx) =>
      tx
        .select({ grant: schema.oauthGrants, client: schema.oauthClients })
        .from(schema.oauthGrants)
        .innerJoin(schema.oauthClients, eq(schema.oauthClients.id, schema.oauthGrants.clientId))
        .where(and(eq(schema.oauthGrants.userId, userId), isNull(schema.oauthGrants.revokedAt)))
        .orderBy(desc(schema.oauthGrants.createdAt)),
    );
  }

  async disconnect(userId: string, grantId: string) {
    await withSystem(this.#db, async (tx) => {
      const n = await this.#revokeGrants(
        tx,
        and(eq(schema.oauthGrants.id, grantId), eq(schema.oauthGrants.userId, userId)),
        'user_disconnected',
      );
      if (n === 0) throw new HttpError(404, 'Not Found');
    });
  }

  /** Ends grants, their refresh tokens (via the grant) and their live access tokens. */
  async #revokeGrants(tx: Tx, where: Parameters<typeof and>[0], reason: string): Promise<number> {
    const grants = await tx
      .update(schema.oauthGrants)
      .set({ revokedAt: new Date(), revokeReason: reason })
      .where(and(where, isNull(schema.oauthGrants.revokedAt)))
      .returning({ id: schema.oauthGrants.id });
    if (grants.length)
      await tx
        .update(schema.sessions)
        .set({ revokedAt: new Date(), revokeReason: reason })
        .where(
          and(
            inArray(
              schema.sessions.oauthGrantId,
              grants.map((g) => g.id),
            ),
            isNull(schema.sessions.revokedAt),
          ),
        );
    return grants.length;
  }

  async #client(clientId: string | undefined) {
    if (!clientId || clientId.length > 100) return undefined;
    const [client] = await withSystem(this.#db, (tx) =>
      tx.select().from(schema.oauthClients).where(eq(schema.oauthClients.clientId, clientId)),
    );
    return client;
  }
}

/** For the consent screen. */
export const scopeDescription = (s: Scope) => SCOPES[s];
