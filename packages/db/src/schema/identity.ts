import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { createdAt, id, updatedAt } from './_shared.ts';

/**
 * `identity` schema: who can sign in and how (CLOUD-2, CLOUD-14). These tables
 * hold credentials and are only touched in system context by the identity
 * module; they are never exposed through row-level-security-scoped queries.
 */
export const identity = pgSchema('identity');

export const users = identity.table(
  'users',
  {
    id: id(),
    email: text('email').notNull(),
    displayName: text('display_name').notNull(),
    status: text('status', { enum: ['active', 'disabled'] })
      .notNull()
      .default('active'),
    isAdmin: boolean('is_admin').notNull().default(false),
    /** A service account for automation (CLOUD-52): no password, only access tokens. */
    isService: boolean('is_service').notNull().default(false),
    /** Consecutive failed sign-ins; reset on success. Drives the lockout backoff. */
    failedLoginCount: integer('failed_login_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    /** Set when an administrator issues a temporary password (CLOUD-42); cleared by changing it. */
    mustChangePassword: boolean('must_change_password').notNull().default(false),
    lastSignInAt: timestamp('last_sign_in_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('users_email_unique').on(sql`lower(${t.email})`),
    check('users_status_valid', sql`${t.status} in ('active', 'disabled')`),
  ],
);

/** Argon2id hashes in PHC string format, kept apart from the user record. */
export const passwordCredentials = identity.table('password_credentials', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  hash: text('hash').notNull(),
  updatedAt: updatedAt(),
});

/**
 * Server-side sessions. Only a SHA-256 of the bearer token is stored, so a
 * database leak doesn't hand out live sessions.
 *
 * `aal` is the authenticator assurance level: 0 = password verified but MFA
 * still required (the session can only complete MFA), 1 = password,
 * 2 = password + second factor.
 */
export const sessions = identity.table(
  'sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    aal: smallint('aal').notNull(),
    /** When the user last proved who they are; used for "recent sign-in" checks. */
    authenticatedAt: timestamp('authenticated_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokeReason: text('revoke_reason'),
    userAgent: text('user_agent'),
    ip: text('ip'),
    /** A browser sign-in, or an app (desktop/mobile client) that signed in through the browser (CLOUD-39). */
    kind: text('kind', { enum: ['browser', 'app', 'token', 'oauth'] })
      .notNull()
      .default('browser'),
    /**
     * What an access token may do (CLOUD-52), e.g. ["files:read"]. Null for
     * browsers and approved apps: everything the person can do.
     */
    scopes: text('scopes').array(),
    /** The app's name as the person approved it, e.g. "Keepbox Desktop on Allen's MacBook". */
    clientName: text('client_name'),
    /** An OAuth access token (CLOUD-56): the grant it came from; revoking the grant ends it. */
    oauthGrantId: uuid('oauth_grant_id').references((): AnyPgColumn => oauthGrants.id, {
      onDelete: 'cascade',
    }),
    /** Where an OAuth access token may be used (RFC 8707): the API (null) or the MCP server. */
    resource: text('resource'),
    /** Signed in through this identity provider (CLOUD-15); signing out ends its session too. */
    ssoProviderId: uuid('sso_provider_id').references((): AnyPgColumn => ssoProviders.id, {
      onDelete: 'set null',
    }),
    /** The provider's ID token (sealed), sent back as a hint when signing out there. */
    ssoIdToken: text('sso_id_token'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('sessions_token_hash_unique').on(t.tokenHash),
    index('sessions_user_active_idx')
      .on(t.userId)
      .where(sql`${t.revokedAt} is null`),
    check('sessions_aal_valid', sql`${t.aal} between 0 and 2`),
  ],
);

/** Single-use password reset tokens (hashed). Issuing a new one voids older ones. */
export const passwordResets = identity.table(
  'password_resets',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    requestedIp: text('requested_ip'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('password_resets_token_hash_unique').on(t.tokenHash)],
);

/**
 * Second factors. TOTP secrets are encrypted with the installation secret
 * (AES-256-GCM). WebAuthn/passkeys can be added as another `kind` later.
 */
export const mfaFactors = identity.table(
  'mfa_factors',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['totp'] }).notNull(),
    secretEncrypted: text('secret_encrypted').notNull(),
    /** Set once the user proved the authenticator works; unverified factors don't count. */
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    /** Last accepted TOTP time step, so a code can't be replayed. */
    lastUsedStep: bigint('last_used_step', { mode: 'number' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('mfa_factors_user_kind_unique').on(t.userId, t.kind),
    check('mfa_factors_kind_valid', sql`${t.kind} in ('totp')`),
  ],
);

/** One-time recovery codes (hashed), shown to the user once when MFA is enabled. */
export const recoveryCodes = identity.table(
  'recovery_codes',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('recovery_codes_user_idx').on(t.userId),
    uniqueIndex('recovery_codes_hash_unique').on(t.codeHash),
  ],
);

// ---- single sign-on (CLOUD-15) ---------------------------------------------------------

export const GROUP_SYNC_MODES = ['off', 'existing', 'create'] as const;
export type GroupSyncMode = (typeof GROUP_SYNC_MODES)[number];

/** An OpenID Connect identity provider people can sign in with. */
export const ssoProviders = identity.table(
  'sso_providers',
  {
    id: id(),
    /** In URLs: /api/v1/auth/sso/{slug}/... */
    slug: text('slug').notNull(),
    /** The sign-in button says "Continue with {name}". */
    name: text('name').notNull(),
    issuer: text('issuer').notNull(),
    clientId: text('client_id').notNull(),
    /** Sealed with the installation secret; null for public clients. */
    clientSecret: text('client_secret'),
    scopes: text('scopes').notNull().default('openid email profile'),
    enabled: boolean('enabled').notNull().default(true),
    /** Create a Keepbox account at someone's first sign-in. */
    autoCreate: boolean('auto_create').notNull().default(true),
    /**
     * Treat every email address this provider sends as verified, for providers
     * that don't send `email_verified` (Microsoft Entra ID, some others). Only
     * for a provider whose directory the administrator controls.
     */
    trustEmail: boolean('trust_email').notNull().default(false),
    /**
     * Ask the provider to show its account picker every time (OpenID Connect
     * prompt=select_account), instead of signing in whoever the browser is
     * already signed in as there.
     */
    selectAccount: boolean('select_account').notNull().default(false),
    /** Only these email domains may sign in (empty: any). */
    allowedDomains: text('allowed_domains')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /**
     * Connect a first sign-in to an existing account with the same (verified)
     * email. Off by default: whoever controls the provider could otherwise
     * take over local accounts.
     */
    linkByEmail: boolean('link_by_email').notNull().default(false),
    /** The claim with the person's groups, e.g. `groups`. */
    groupsClaim: text('groups_claim').notNull().default('groups'),
    /** Keep Keepbox group memberships in step with the provider's groups. */
    groupSync: text('group_sync', { enum: GROUP_SYNC_MODES }).notNull().default('off'),
    /** Members of this provider group are Keepbox administrators. */
    adminGroup: text('admin_group'),
    /** Signing out of Keepbox signs out at the provider too. */
    endSession: boolean('end_session').notNull().default(true),
    lastCheckAt: timestamp('last_check_at', { withTimezone: true }),
    lastCheckError: text('last_check_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('sso_providers_slug_unique').on(t.slug),
    check('sso_providers_slug_valid', sql`${t.slug} ~ '^[a-z0-9][a-z0-9-]{0,39}$'`),
    check('sso_providers_group_sync_valid', sql`${t.groupSync} in ('off', 'existing', 'create')`),
  ],
);

/** An account at a provider, connected to a Keepbox account. */
export const userIdentities = identity.table(
  'user_identities',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => ssoProviders.id, { onDelete: 'cascade' }),
    /** The provider's stable subject identifier (`sub`). */
    subject: text('subject').notNull(),
    email: text('email'),
    /** Administrator rights came from the provider's admin group (and go with it). */
    adminFromProvider: boolean('admin_from_provider').notNull().default(false),
    createdAt: createdAt(),
    lastSignInAt: timestamp('last_sign_in_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('user_identities_subject_unique').on(t.providerId, t.subject),
    uniqueIndex('user_identities_user_provider_unique').on(t.userId, t.providerId),
  ],
);

/** A sign-in in progress: PKCE verifier, nonce and where to go after (single use, 10 minutes). */
export const ssoStates = identity.table('sso_states', {
  stateHash: text('state_hash').primaryKey(),
  providerId: uuid('provider_id')
    .notNull()
    .references(() => ssoProviders.id, { onDelete: 'cascade' }),
  codeVerifier: text('code_verifier').notNull(),
  nonce: text('nonce').notNull(),
  returnTo: text('return_to').notNull().default('/files'),
  /** Set when a signed-in person is connecting this provider to their account. */
  linkUserId: uuid('link_user_id').references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

/** Group memberships that came from a provider, so they can be removed with it. */
export const ssoGroupMemberships = identity.table(
  'sso_group_memberships',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    groupId: uuid('group_id').notNull(),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => ssoProviders.id, { onDelete: 'cascade' }),
  },
  (t) => [uniqueIndex('sso_group_memberships_unique').on(t.userId, t.groupId, t.providerId)],
);

// ---- LDAP / Active Directory (CLOUD-16) -------------------------------------------------

export const DEPROVISION_MODES = ['disable', 'none'] as const;

/** A directory people sign in with, and that Keepbox keeps accounts in step with. */
export const directories = identity.table(
  'directories',
  {
    id: id(),
    name: text('name').notNull(),
    /** ldap://host:389 or ldaps://host:636. */
    url: text('url').notNull(),
    /** Upgrade ldap:// with StartTLS. */
    startTls: boolean('start_tls').notNull().default(false),
    /** A PEM certificate authority to trust for this directory (private CAs). */
    caCert: text('ca_cert'),
    /** A read-only service account that looks people and groups up. */
    bindDn: text('bind_dn').notNull(),
    /** Sealed with the installation secret. */
    bindPassword: text('bind_password').notNull(),
    userBaseDn: text('user_base_dn').notNull(),
    userFilter: text('user_filter').notNull().default('(objectClass=inetOrgPerson)'),
    /** What people type to sign in (besides their email): uid, sAMAccountName… */
    loginAttribute: text('login_attribute').notNull().default('uid'),
    /** A stable identifier: entryUUID (OpenLDAP) or objectGUID (Active Directory). */
    idAttribute: text('id_attribute').notNull().default('entryUUID'),
    emailAttribute: text('email_attribute').notNull().default('mail'),
    nameAttribute: text('name_attribute').notNull().default('cn'),
    groupBaseDn: text('group_base_dn'),
    groupFilter: text('group_filter').notNull().default('(objectClass=groupOfNames)'),
    groupMemberAttribute: text('group_member_attribute').notNull().default('member'),
    groupNameAttribute: text('group_name_attribute').notNull().default('cn'),
    groupSync: text('group_sync', { enum: GROUP_SYNC_MODES }).notNull().default('off'),
    adminGroup: text('admin_group'),
    autoCreate: boolean('auto_create').notNull().default(true),
    linkByEmail: boolean('link_by_email').notNull().default(false),
    /** What happens to accounts whose directory entry is gone or disabled. */
    deprovision: text('deprovision', { enum: DEPROVISION_MODES }).notNull().default('disable'),
    syncIntervalMinutes: integer('sync_interval_minutes').notNull().default(60),
    enabled: boolean('enabled').notNull().default(true),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    lastSyncResult: text('last_sync_result'),
    lastSyncError: text('last_sync_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('directories_group_sync_valid', sql`${t.groupSync} in ('off', 'existing', 'create')`),
    check('directories_deprovision_valid', sql`${t.deprovision} in ('disable', 'none')`),
    check('directories_interval_valid', sql`${t.syncIntervalMinutes} between 5 and 10080`),
  ],
);

/** A directory entry connected to a Keepbox account. */
export const directoryAccounts = identity.table(
  'directory_accounts',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    directoryId: uuid('directory_id')
      .notNull()
      .references(() => directories.id, { onDelete: 'cascade' }),
    /** The entry's stable identifier (see `directories.id_attribute`). */
    externalId: text('external_id').notNull(),
    dn: text('dn').notNull(),
    username: text('username'),
    email: text('email'),
    adminFromDirectory: boolean('admin_from_directory').notNull().default(false),
    /** The account was disabled because its entry went away; it comes back with it. */
    disabledBySync: boolean('disabled_by_sync').notNull().default(false),
    createdAt: createdAt(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    lastSignInAt: timestamp('last_sign_in_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('directory_accounts_external_unique').on(t.directoryId, t.externalId),
    uniqueIndex('directory_accounts_user_unique').on(t.userId, t.directoryId),
  ],
);

/** Group memberships that came from a directory, so they can be removed with it. */
export const directoryGroupMemberships = identity.table(
  'directory_group_memberships',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    groupId: uuid('group_id').notNull(),
    directoryId: uuid('directory_id')
      .notNull()
      .references(() => directories.id, { onDelete: 'cascade' }),
  },
  (t) => [uniqueIndex('directory_group_memberships_unique').on(t.userId, t.groupId, t.directoryId)],
);

// ---- client apps signing in through the browser (CLOUD-39) -------------------------------

/**
 * An app asking to sign in. It shows `code` to the person and polls with its
 * secret poll token; the person signs in in a browser, compares the code and
 * approves; the app then collects its token once.
 */
export const clientLogins = identity.table('client_logins', {
  id: id(),
  pollTokenHash: text('poll_token_hash').notNull(),
  /** Short code shown by both the app and the approval page. */
  code: text('code').notNull(),
  clientName: text('client_name').notNull(),
  status: text('status', { enum: ['pending', 'approved', 'denied', 'collected'] })
    .notNull()
    .default('pending'),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  /** The app's session token, sealed, held only until the app collects it. */
  sealedToken: text('sealed_token'),
  /** Where the browser goes after the answer (an app's own URL scheme, CLOUD-58). */
  returnUrl: text('return_url'),
  ip: text('ip'),
  createdAt: createdAt(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

/**
 * OAuth apps (CLOUD-56, ADR-0037). Administrators register trusted apps;
 * MCP clients and other tools register themselves (RFC 7591) and are shown
 * as such on the consent screen.
 */
export const oauthClients = identity.table(
  'oauth_clients',
  {
    id: id(),
    /** The public client_id. */
    clientId: text('client_id').notNull(),
    name: text('name').notNull(),
    redirectUris: text('redirect_uris').array().notNull(),
    /** Confidential apps authenticate with a secret (only its hash is kept); public ones rely on PKCE. */
    secretHash: text('secret_hash'),
    clientUri: text('client_uri'),
    logoUri: text('logo_uri'),
    registration: text('registration', { enum: ['admin', 'dynamic', 'extension'] }).notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    disabled: boolean('disabled').notNull().default(false),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('oauth_clients_client_id_unique').on(t.clientId)],
);

/** A person allowed an app (one per approval); its tokens hang off it. */
export const oauthGrants = identity.table(
  'oauth_grants',
  {
    id: id(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    scopes: text('scopes').array().notNull(),
    resource: text('resource'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokeReason: text('revoke_reason'),
    createdAt: createdAt(),
  },
  (t) => [index('oauth_grants_user_idx').on(t.userId)],
);

/** Authorization codes: one minute, single use, PKCE-bound. */
export const oauthCodes = identity.table(
  'oauth_codes',
  {
    id: id(),
    codeHash: text('code_hash').notNull(),
    grantId: uuid('grant_id')
      .notNull()
      .references(() => oauthGrants.id, { onDelete: 'cascade' }),
    redirectUri: text('redirect_uri').notNull(),
    codeChallenge: text('code_challenge').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('oauth_codes_code_hash_unique').on(t.codeHash)],
);

/** Refresh tokens rotate on every use; replaying a used one revokes the whole grant. */
export const oauthRefreshTokens = identity.table(
  'oauth_refresh_tokens',
  {
    id: id(),
    tokenHash: text('token_hash').notNull(),
    grantId: uuid('grant_id')
      .notNull()
      .references(() => oauthGrants.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('oauth_refresh_tokens_hash_unique').on(t.tokenHash),
    index('oauth_refresh_tokens_grant_idx').on(t.grantId),
  ],
);

/**
 * Extensions installed by administrators (CLOUD-55, ADR-0039). Each has an
 * OAuth client of registration "extension", so people's approvals are
 * ordinary grants (listed under Connected apps, revocable).
 */
export const extensions = identity.table(
  'extensions',
  {
    id: id(),
    /** The manifest's reverse-domain id. */
    extensionId: text('extension_id').notNull(),
    manifestUrl: text('manifest_url').notNull(),
    origin: text('origin').notNull(),
    manifest: jsonb('manifest').$type<Record<string, unknown>>().notNull(),
    version: text('version').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    /** Fetched from a private network (allowed by the administrator who installed it). */
    allowPrivate: boolean('allow_private').notNull().default(false),
    oauthClientId: uuid('oauth_client_id')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    installedBy: uuid('installed_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('extensions_extension_id_unique').on(t.extensionId)],
);
