import { sql } from 'drizzle-orm';
import { pools } from './storage.ts';
import { boolean, check, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** `admin` schema: installation-wide settings, owned by the admin module (ADR-0005). */
export const admin = pgSchema('admin');

/**
 * Singleton row identifying this installation (ADR-0002). `instance_id` is the
 * stable identity clients key their local state by. It must survive backup/restore.
 */
export const instance = admin.table(
  'instance',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    instanceId: uuid('instance_id').notNull().defaultRandom(),
    name: text('name').notNull(),
    /** Face recognition allowed on this installation (CLOUD-44); libraries still opt in. */
    facesEnabled: boolean('faces_enabled').notNull().default(false),
    /** Apps and MCP clients may register themselves with OAuth (CLOUD-56); people still approve each one. */
    oauthDynamicRegistration: boolean('oauth_dynamic_registration').notNull().default(true),
    /**
     * Sharing rules (CLOUD-66, ADR-0046). `links` are public links; `shares` are
     * shares with people and groups. The personal-space rules are final; team
     * spaces must also turn each one on themselves (`authz.space_sharing`).
     */
    personalLinks: boolean('personal_links').notNull().default(true),
    personalShares: boolean('personal_shares').notNull().default(true),
    teamLinks: boolean('team_links').notNull().default(true),
    teamShares: boolean('team_shares').notNull().default(true),
    /** Pool for new files when a space has none set (CLOUD-38). */
    defaultStoragePool: text('default_storage_pool')
      .notNull()
      .default('default')
      .references(() => pools.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('instance_singleton', sql`${t.singleton} = true`)],
);

export const MAIL_PROVIDERS = [
  'smtp',
  'postmark',
  'resend',
  'sendgrid',
  'mailgun',
  'microsoft365',
] as const;

/**
 * Outgoing email (CLOUD-42): one row, configured under Admin → Email. The
 * SMTP password or API key is sealed with a key derived from APP_SECRET and
 * never returned. No row means email is off (messages are only logged).
 */
export const mailer = admin.table(
  'mailer',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    provider: text('provider', { enum: MAIL_PROVIDERS }).notNull(),
    fromName: text('from_name').notNull(),
    fromAddress: text('from_address').notNull(),
    /** SMTP host/port/security/username, Mailgun domain/region; never secrets. */
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
    /** SMTP password or API key, sealed. Null for SMTP servers without auth. */
    secret: text('secret'),
    lastTestAt: timestamp('last_test_at', { withTimezone: true }),
    lastTestOk: boolean('last_test_ok'),
    lastTestError: text('last_test_error'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('mailer_singleton', sql`${t.singleton} = true`)],
);

/** What an office server can do, from its WOPI discovery document (CLOUD-28). */
export interface OfficeDiscovery {
  /** Extension → action → URL template, e.g. docx → { edit, view }. */
  actions: Record<string, Partial<Record<'edit' | 'view' | 'editnew' | 'embedview', string>>>;
  /** Proof keys (base64 SPKI parts), when the server publishes them. */
  proofKey: { modulus: string; exponent: string; oldModulus: string; oldExponent: string } | null;
  productName: string | null;
}

/**
 * The office server documents open in (CLOUD-28, ADR-0025): Collabora,
 * ONLYOFFICE or Euro-Office, spoken to over WOPI. One per installation.
 */
export const office = admin.table(
  'office',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    enabled: boolean('enabled').notNull().default(true),
    /** The office server as browsers reach it, e.g. https://office.example.com. */
    serverUrl: text('server_url').notNull(),
    /** Where Keepbox fetches the discovery, if not the server URL (e.g. http://office:9980 in Compose). */
    discoveryUrl: text('discovery_url'),
    /** Format of new documents (CLOUD-29): Microsoft Office or OpenDocument. */
    newFormat: text('new_format', { enum: ['ooxml', 'odf'] })
      .notNull()
      .default('ooxml'),
    /** Who set it up: an administrator, or the installation (OFFICE_URL) at startup. */
    source: text('source', { enum: ['admin', 'installation'] })
      .notNull()
      .default('admin'),
    /** Keepbox as the office server reaches it (defaults to the public URL). */
    wopiUrl: text('wopi_url'),
    discovery: jsonb('discovery').$type<OfficeDiscovery>(),
    lastCheckAt: timestamp('last_check_at', { withTimezone: true }),
    lastCheckOk: boolean('last_check_ok'),
    lastCheckError: text('last_check_error'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('office_singleton', sql`${t.singleton} = true`)],
);
