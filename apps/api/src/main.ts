import { join } from 'node:path';
import { ResourceTokens } from '@keepbox/authz';
import { loadConfig } from '@keepbox/config';
import { Mailer, messages } from '@keepbox/mail';
import { MediaLibrary } from '@keepbox/media';
import { FilesService, ShareLinks, StoragePools, UploadSessions } from '@keepbox/files';
import {
  assertRowSecurityEnforced,
  createDb,
  getOrCreateInstance,
  UnsafeDatabaseRoleError,
  type InstanceInfo,
} from '@keepbox/db';
import { createLogger } from '@keepbox/logger';
import { createBlobStore, storageConfigFromEnv } from '@keepbox/storage';
import { buildApp } from './app.ts';
import { OfficeService } from './modules/office/service.ts';
import { IdentityService, type Notifier } from './modules/identity/service.ts';

const config = loadConfig();
const blobs = createBlobStore(storageConfigFromEnv(config));
const logger = createLogger({ service: 'api', level: config.LOG_LEVEL });
const { db, listen, close } = createDb(config.DATABASE_URL);

// Refuse to run as a role that bypasses row-level security (ADR-0013). If the
// database is unreachable, start anyway and let /readyz report it.
await assertRowSecurityEnforced(db).catch((err: unknown) => {
  if (err instanceof UnsafeDatabaseRoleError) {
    logger.fatal(err.message);
    process.exit(1);
  }
  logger.warn({ err }, 'database not reachable at startup');
});

const pools = new StoragePools(db, blobs, { appSecret: config.APP_SECRET });
const files = new FilesService(db, pools, {
  defaultQuotaBytes: config.DEFAULT_SPACE_QUOTA_BYTES,
  maxUploadBytes: config.MAX_UPLOAD_BYTES,
});

// Outgoing email is configured under Admin → Email (CLOUD-42). Until it is,
// development logs reset links; production says plainly that nothing was sent
// (and never logs the link there).
const mailer = new Mailer(db, config.APP_SECRET, logger.child({ module: 'mail' }));
const notifier: Notifier = {
  async passwordReset(to, link) {
    if (await mailer.send(messages.passwordReset(config.INSTANCE_NAME, to, link))) return;
    if (config.NODE_ENV === 'development') {
      logger.info({ to: to.email, link }, 'password reset link (development only)');
    }
  },
  async invitation(to, link, invitedBy) {
    await mailer.send(messages.invitation(config.INSTANCE_NAME, to, link, invitedBy));
  },
  canSend: async () => (await mailer.config()) !== null,
  async appApproved(to, app) {
    const sessionsUrl = new URL('/account/security', config.PUBLIC_URL).toString();
    await mailer.send(messages.appApproved(config.INSTANCE_NAME, to, app, sessionsUrl));
  },
};

const identity = new IdentityService(
  db,
  {
    appSecret: config.APP_SECRET,
    publicUrl: config.PUBLIC_URL,
    instanceName: config.INSTANCE_NAME,
    sessionIdleHours: config.SESSION_IDLE_HOURS,
    sessionMaxHours: config.SESSION_MAX_HOURS,
    setupToken: config.SETUP_TOKEN,
  },
  notifier,
  logger.child({ module: 'identity' }),
);

let instance: Promise<InstanceInfo> | undefined;
const media = new MediaLibrary(db, pools, {
  defaultQuotaBytes: config.DEFAULT_SPACE_QUOTA_BYTES,
  maxUploadBytes: config.MAX_UPLOAD_BYTES,
});
// Office documents (CLOUD-28): the bundled office server is connected after start-up.
const office = new OfficeService(db, files, {
  appSecret: config.APP_SECRET,
  publicUrl: config.PUBLIC_URL,
});
const app = await buildApp({
  thumbnailCacheDir: join(config.CACHE_DIR, 'thumbnails'),
  office,
  listen,
  logger,
  publicUrl: config.PUBLIC_URL,
  appSecret: config.APP_SECRET,
  localStorageRoots: config.STORAGE_LOCAL_ALLOWED_ROOTS,
  instanceName: config.INSTANCE_NAME,
  mailer,
  media,
  db,
  files,
  uploads: new UploadSessions(db, files, { media }),
  links: new ShareLinks(db, files, {
    appSecret: config.APP_SECRET,
    policy: { enabled: config.PUBLIC_LINKS_ENABLED, maxDays: config.PUBLIC_LINK_MAX_DAYS },
  }),
  identity,
  resourceTokens: new ResourceTokens(config.APP_SECRET),
  trustProxy: config.TRUST_PROXY,
  updater:
    config.KEEPBOX_UPDATER_STATE && config.KEEPBOX_UPDATE_INBOX
      ? { state: config.KEEPBOX_UPDATER_STATE, inbox: config.KEEPBOX_UPDATE_INBOX }
      : undefined,
  readinessChecks: {
    postgres: () => assertRowSecurityEnforced(db),
    storage: () => blobs.check(),
  },
  getInstance: () => {
    instance ??= getOrCreateInstance(db, config.INSTANCE_NAME).catch((err: unknown) => {
      instance = undefined;
      throw err;
    });
    return instance;
  },
});

const shutdown = async (signal: string) => {
  logger.info({ signal }, 'shutting down');
  await app.close();
  await close();
  process.exit(0);
};
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));

// The installation's settings row: settings like face recognition are written to it.
await getOrCreateInstance(db, config.INSTANCE_NAME);
await app.listen({ host: config.API_HOST, port: config.API_PORT });
// First run: creating the first administrator needs a token only the operator can see.
void identity
  .needsSetup()
  .then((needed) => {
    if (needed)
      logger.warn(
        `No administrator yet. Open ${new URL('/setup', config.PUBLIC_URL).toString()} and enter ${
          config.SETUP_TOKEN
            ? 'the SETUP_TOKEN you configured'
            : `this setup token: ${identity.setupToken}`
        }`,
      );
  })
  .catch(() => {});
// Notice when the office server stops answering (admins are notified, CLOUD-48).
setInterval(() => {
  void office
    .settings()
    .then((s) => (s?.enabled ? office.check() : null))
    .catch((err: unknown) => logger.warn({ err }, 'office health check failed'));
}, 10 * 60_000).unref();
if (config.OFFICE_URL) {
  void office.connectInstallationServer(
    {
      serverUrl: config.OFFICE_URL,
      discoveryUrl: config.OFFICE_DISCOVERY_URL,
      wopiUrl: config.OFFICE_WOPI_URL,
    },
    logger.child({ module: 'office' }),
  );
}
