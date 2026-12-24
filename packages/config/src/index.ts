import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';

/** The nearest ancestor of the working directory holding pnpm-workspace.yaml, else the working directory. */
function projectRoot(from = process.cwd()): string {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const up = dirname(dir);
    if (up === dir) return resolve(from);
    dir = up;
  }
}

const resolveFromProjectRoot = (path: string) =>
  isAbsolute(path) ? path : resolve(projectRoot(), path);

/**
 * Environment configuration shared by every process. Validated once at boot so a
 * misconfigured installation fails fast with a readable message (ADR-0011).
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  PUBLIC_URL: z.url().default('http://localhost:3000'),
  INSTANCE_NAME: z.string().min(1).default('Keepbox'),

  API_HOST: z.string().default('0.0.0.0'),
  /**
   * Which peers may set X-Forwarded-For (client IPs drive rate limits and the
   * session list). Defaults to loopback and private networks, i.e. a reverse proxy
   * on the same host or Docker network. Comma-separated addresses, CIDRs or presets.
   */
  TRUST_PROXY: z.string().default('loopback,uniquelocal'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(4001),

  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  VALKEY_URL: z.url({ protocol: /^rediss?$/ }).default('redis://localhost:6379'),
  /** Key prefix in Valkey, so several installations can share one server. */
  QUEUE_PREFIX: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .default('cloud'),

  /**
   * Installation secret used to encrypt MFA secrets and key one-time-code
   * hashes. At least 32 characters; keep it stable and backed up with the database.
   */
  APP_SECRET: z.string().min(32, 'APP_SECRET must be at least 32 characters'),
  /**
   * First-run setup token. Until the first administrator exists, creating one
   * needs this token (so nobody else can claim a freshly installed server).
   * Unset: a random one is generated at start-up and written to the API log.
   */
  SETUP_TOKEN: z.string().min(16, 'SETUP_TOKEN must be at least 16 characters').optional(),
  /** A session ends after this much inactivity... */
  SESSION_IDLE_HOURS: z.coerce
    .number()
    .positive()
    .default(14 * 24),
  /** ...and in any case this long after sign-in. */
  SESSION_MAX_HOURS: z.coerce
    .number()
    .positive()
    .default(30 * 24),

  /** Retention (CLOUD-20): trash is purged after N days; old versions beyond the newest N are pruned after N days. */
  /** Default storage quota per space in bytes when none is set (0 = unlimited). */
  DEFAULT_SPACE_QUOTA_BYTES: z.coerce.number().int().nonnegative().default(0),
  /**
   * The largest single upload in bytes (0 = no limit beyond the space's
   * quota). Uploads of unknown length are cut off once they pass it.
   */
  MAX_UPLOAD_BYTES: z.coerce.number().int().nonnegative().default(0),
  /** Public share links (CLOUD-21): on/off for the installation, and the longest allowed lifetime (0 = no limit). */
  PUBLIC_LINKS_ENABLED: z.stringbool().default(true),
  PUBLIC_LINK_MAX_DAYS: z.coerce.number().int().nonnegative().default(0),
  FILES_TRASH_DAYS: z.coerce.number().int().positive().default(30),
  FILES_KEEP_VERSIONS: z.coerce.number().int().positive().default(50),
  FILES_VERSION_DAYS: z.coerce.number().int().nonnegative().default(30),
  /**
   * "Extract here" limits (zip bombs), applied whatever the space's quota:
   * the most an archive may expand to in all (bytes), how many times its own
   * size it may expand to (once past 100 MB), and how many entries it may hold.
   */
  EXTRACT_MAX_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(50 * 1024 ** 3),
  EXTRACT_MAX_RATIO: z.coerce.number().positive().default(100),
  EXTRACT_MAX_ENTRIES: z.coerce.number().int().positive().default(250_000),

  /**
   * The bundled office server (CLOUD-28, ADR-0025). When set, Keepbox connects
   * it at startup unless an administrator has set one up under Admin → Office.
   * OFFICE_URL: as browsers reach it (often Keepbox's own address, with the
   * reverse proxy sending its paths to the office container).
   * OFFICE_DISCOVERY_URL: where Keepbox fetches its discovery (e.g. http://office:9980).
   * OFFICE_WOPI_URL: Keepbox's address as the office server reaches it (e.g. http://api:4000).
   */
  OFFICE_URL: z.url().optional(),
  OFFICE_DISCOVERY_URL: z.url().optional(),
  OFFICE_WOPI_URL: z.url().optional(),

  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  /**
   * Where the local driver keeps blobs. A relative path is resolved against
   * the project root (the folder with pnpm-workspace.yaml), not each
   * process's working directory, so the API and the worker always agree.
   */
  STORAGE_LOCAL_ROOT: z.string().default('./data/blobs').transform(resolveFromProjectRoot),
  /** Rebuildable files (thumbnails), shared by the API and the worker. Not in /tmp: it can be RAM. */
  CACHE_DIR: z.string().default('./data/cache').transform(resolveFromProjectRoot),
  /**
   * Optional: folders (comma-separated) that administrators may put storage
   * pools in from Admin → Storage → Folder on this server. Unset means any
   * folder except system ones.
   */
  STORAGE_LOCAL_ALLOWED_ROOTS: z
    .string()
    .optional()
    .transform((v) =>
      (v ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map(resolveFromProjectRoot),
    ),
  /**
   * The Linux installer's updater (Admin → Updates): root's status folder and
   * the folder the app leaves requests in. Both are set by the installer;
   * unset means this server can't update itself (Docker, development).
   */
  KEEPBOX_UPDATER_STATE: z.string().optional(),
  KEEPBOX_UPDATE_INBOX: z.string().optional(),
  /** S3-compatible storage (AWS, Garage, MinIO, R2, B2…), used when STORAGE_DRIVER=s3. */
  S3_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: z.stringbool().default(false),
  S3_SERVER_SIDE_ENCRYPTION: z.stringbool().default(false),
});

const configSchema = envSchema
  .refine((c) => !(c.NODE_ENV === 'production' && c.APP_SECRET.startsWith('dev-only')), {
    path: ['APP_SECRET'],
    message: 'the development placeholder cannot be used in production',
  })
  .refine(
    (c) =>
      c.STORAGE_DRIVER !== 's3' || (c.S3_BUCKET && c.S3_ACCESS_KEY_ID && c.S3_SECRET_ACCESS_KEY),
    {
      path: ['STORAGE_DRIVER'],
      message: 'STORAGE_DRIVER=s3 needs S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY',
    },
  );

export type Config = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new ConfigError(`Invalid configuration:\n${details}`);
  }
  return result.data;
}
