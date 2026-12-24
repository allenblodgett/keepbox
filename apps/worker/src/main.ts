import { ArchiveExtractor, FilesService, StoragePools } from '@keepbox/files';
import { loadConfig } from '@keepbox/config';
import { assertRowSecurityEnforced, createDb, UnsafeDatabaseRoleError } from '@keepbox/db';
import { createLogger } from '@keepbox/logger';
import { createBlobStore, storageConfigFromEnv } from '@keepbox/storage';
import {
  closeQueues,
  createConnection,
  createQueues,
  queueStats,
  startOutboxRelay,
  startWorker,
} from '@keepbox/queue';
import { CONCURRENCY, LOCK_DURATION_MS, createHandlers } from './handlers/index.ts';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { FaceAnalyzer, FileThumbnails, MetadataReader, Renderer } from '@keepbox/media';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { startMaintenance } from './maintenance.ts';
import { Mailer } from '@keepbox/mail';
import { WebhookService } from '@keepbox/webhooks';
import { createHealthServer } from './health.ts';

const config = loadConfig();
const blobs = createBlobStore(storageConfigFromEnv(config));
const logger = createLogger({ service: 'worker', level: config.LOG_LEVEL });
const { db, close } = createDb(config.DATABASE_URL, { max: 5 });
// Maintenance sweeps every pool admins have added, not just the built-in one (CLOUD-38).
const pools = new StoragePools(db, blobs, { appSecret: config.APP_SECRET });

await assertRowSecurityEnforced(db).catch((err: unknown) => {
  if (err instanceof UnsafeDatabaseRoleError) {
    logger.fatal(err.message);
    process.exit(1);
  }
  logger.warn({ err }, 'database not reachable at startup');
});

const connection = createConnection(config.VALKEY_URL);
connection.on('error', (err) => logger.warn({ err }, 'valkey connection error'));
const queues = createQueues(connection, config.QUEUE_PREFIX);

// Every worker process runs the relay; SKIP LOCKED keeps several relays from colliding.
const relay = startOutboxRelay(db, queues, { logger: logger.child({ component: 'relay' }) });
const reader = new MetadataReader();
const renderer = new Renderer();
// Face models are optional (`pnpm models:fetch`); without them face jobs record an error.
const faces = new FaceAnalyzer();
if (!faces.available()) logger.info('face models not installed: face recognition jobs will wait');
const webhookService = new WebhookService(db, config.APP_SECRET);
const files = new FilesService(db, pools, { defaultQuotaBytes: config.DEFAULT_SPACE_QUOTA_BYTES });
// Files thumbnails made ahead of time, into the cache the API serves from.
const thumbnails = new FileThumbnails(files, renderer, {
  cacheDir: join(config.CACHE_DIR, 'thumbnails'),
  officeUrl: () => Promise.resolve(null),
  log: logger.child({ module: 'thumbnails' }),
});
// Scratch space for rendering, on disk (not /tmp, which can be a RAM disk);
// whatever a killed job left behind is cleared at startup.
const scratchDir = join(config.CACHE_DIR, 'scratch');
await rm(scratchDir, { recursive: true, force: true });
await mkdir(scratchDir, { recursive: true });
const handlersByQueue = createHandlers({
  scratchDir,
  db,
  pools,
  reader,
  renderer,
  faces,
  defaultQuotaBytes: config.DEFAULT_SPACE_QUOTA_BYTES,
  // Webhooks (CLOUD-53): events become deliveries; the maintenance loop sends them.
  webhooks: { service: webhookService, publicUrl: config.PUBLIC_URL },
  // "Extract here" for zip archives (CLOUD-51).
  extractor: new ArchiveExtractor(db, files, {
    maxTotalBytes: config.EXTRACT_MAX_BYTES,
    maxTotalRatio: config.EXTRACT_MAX_RATIO,
    maxEntries: config.EXTRACT_MAX_ENTRIES,
  }),
  thumbnails,
});
// Notification emails (CLOUD-48) use the installation's email settings (Admin → Email).
const mailer = new Mailer(db, config.APP_SECRET, logger.child({ module: 'mail' }));
const workers = Object.entries(handlersByQueue).map(([queue, handlers]) =>
  startWorker({
    db,
    connection,
    prefix: config.QUEUE_PREFIX,
    queue: queue as keyof typeof handlersByQueue,
    handlers,
    logger,
    concurrency: CONCURRENCY[queue] ?? 4,
    ...(LOCK_DURATION_MS[queue] && { lockDurationMs: LOCK_DURATION_MS[queue] }),
  }),
);

// A blocked event loop is what makes job locks lapse: say so when it happens.
const loopDelay = monitorEventLoopDelay({ resolution: 50 });
loopDelay.enable();
setInterval(() => {
  const maxMs = loopDelay.max / 1e6;
  if (maxMs > 5_000) logger.warn({ maxMs: Math.round(maxMs) }, 'event loop was blocked');
  loopDelay.reset();
}, 30_000).unref();

const maintenance = await startMaintenance({
  db,
  pools,
  connection,
  prefix: config.QUEUE_PREFIX,
  logger,
  mailer,
  email: { publicUrl: config.PUBLIC_URL, instanceName: config.INSTANCE_NAME },
  appSecret: config.APP_SECRET,
  webhooks: webhookService,
  allowPlain: new URL(config.PUBLIC_URL).protocol === 'http:',
  policy: {
    trashDays: config.FILES_TRASH_DAYS,
    keepVersions: config.FILES_KEEP_VERSIONS,
    versionDays: config.FILES_VERSION_DAYS,
    blobGraceHours: 24,
  },
});

const health = createHealthServer(
  {
    postgres: () => assertRowSecurityEnforced(db),
    valkey: () => connection.ping(),
    storage: () => blobs.check(),
  },
  () => queueStats(queues),
);
health.listen(config.WORKER_HEALTH_PORT, () => {
  logger.info(
    { port: config.WORKER_HEALTH_PORT, queues: Object.keys(handlersByQueue) },
    'worker started',
  );
});

const shutdown = async (signal: string) => {
  logger.info({ signal }, 'shutting down');
  health.close();
  await relay.stop();
  // Running jobs get a little time to finish; a long video render doesn't hold
  // up a restart (it is picked up again as a stalled job).
  await Promise.race([
    Promise.all([...workers.map((w) => w.close()), maintenance.close()]),
    new Promise((resolve) => setTimeout(resolve, 20_000)),
  ]);
  await reader.close();
  await renderer.close();
  await faces.close();
  await closeQueues(queues);
  connection.disconnect();
  await close();
  process.exit(0);
};
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
