import { Mailer } from '@keepbox/mail';
import { MediaLibrary } from '@keepbox/media';
import { randomInt, randomUUID } from 'node:crypto';
import type { AuthResult } from '@keepbox/contracts';
import { ResourceTokens } from '@keepbox/authz';
import { createDb, type DbHandle, getOrCreateInstance } from '@keepbox/db';
import { FilesService, ShareLinks, StoragePools, UploadSessions } from '@keepbox/files';
import { LocalBlobStore } from '@keepbox/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '@keepbox/logger';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { inject } from 'vitest';
import { buildApp } from '../src/app.ts';
import { IdentityService } from '../src/modules/identity/service.ts';
import { OfficeService } from '../src/modules/office/service.ts';
import { RealtimeHub, type HubOptions } from '../src/modules/realtime/hub.ts';

export const PUBLIC_URL = 'http://cloud.test';
export const ORIGIN = new URL(PUBLIC_URL).origin;
export const PASSWORD = 'correct horse battery staple';
/** First-run setup's one-time token in tests (production prints a random one). */
export const SETUP_TOKEN = 'test-setup-token-0123456789';

export interface Harness {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: DbHandle;
  files: FilesService;
  realtime: RealtimeHub;
  resetLinks: { email: string; link: string }[];
  /** Invitation emails "sent" (the real Mailer decides whether email is set up). */
  invitations: { email: string; link: string; invitedBy: string }[];
  /** "An app was signed in to your account" notices sent. */
  appApprovals: { email: string; clientName: string }[];
  close: () => Promise<void>;
}

export async function createHarness(
  options: {
    ready?: boolean;
    databaseUrl?: string;
    officeFetch?: typeof fetch;
    realtime?: HubOptions;
    updater?: { state: string; inbox: string } | undefined;
  } = {},
): Promise<Harness> {
  const db = createDb(options.databaseUrl ?? inject('databaseUrl'), { max: 6 });
  const logger = createLogger({ service: 'api-test', level: 'silent' });
  const resetLinks: Harness['resetLinks'] = [];
  const invitations: Harness['invitations'] = [];
  const appApprovals: Harness['appApprovals'] = [];
  const mailer = new Mailer(db.db, 'test-secret-'.padEnd(40, 'x'), logger);
  const identity = new IdentityService(
    db.db,
    {
      appSecret: 'test-secret-'.padEnd(40, 'x'),
      publicUrl: PUBLIC_URL,
      instanceName: 'Test Cloud',
      sessionIdleHours: 24,
      sessionMaxHours: 72,
      setupToken: SETUP_TOKEN,
    },
    {
      passwordReset: (to, link) => {
        resetLinks.push({ email: to.email, link });
        return Promise.resolve();
      },
      invitation: (to, link, invitedBy) => {
        invitations.push({ email: to.email, link, invitedBy });
        return Promise.resolve();
      },
      canSend: async () => (await mailer.config()) !== null,
      appApproved: (to, app) => {
        appApprovals.push({ email: to.email, clientName: app.clientName });
        return Promise.resolve();
      },
    },
    logger,
  );
  const blobRoot = mkdtempSync(join(tmpdir(), 'cloud-api-blobs-'));
  const files = new FilesService(
    db.db,
    new StoragePools(db.db, new LocalBlobStore(blobRoot), {
      appSecret: 'test-secret-'.padEnd(40, 'x'),
    }),
  );
  const media = new MediaLibrary(db.db, files.pools);
  const realtime = new RealtimeHub(db.db, db.listen, logger, options.realtime);
  const app = await buildApp({
    logger,
    publicUrl: PUBLIC_URL,
    updater: options.updater,
    appSecret: 'test-secret-'.padEnd(40, 'x'),
    instanceName: 'Test Cloud',
    mailer,
    media,
    db: db.db,
    realtime,
    files,
    // Small parts keep HTTP tests fast; production uses at least 8 MiB.
    uploads: new UploadSessions(db.db, files, { minChunkSize: 256 * 1024, media }),
    links: new ShareLinks(db.db, files, {
      appSecret: 'test-secret-'.padEnd(40, 'x'),
      policy: { enabled: true, maxDays: 0 },
    }),
    identity,
    ...(options.officeFetch && {
      office: new OfficeService(db.db, files, {
        appSecret: 'test-secret-'.padEnd(40, 'x'),
        publicUrl: PUBLIC_URL,
        fetch: options.officeFetch,
      }),
    }),
    resourceTokens: new ResourceTokens('test-secret-'.padEnd(40, 'x')),
    readinessChecks: { postgres: () => Promise.resolve() },
    // Creates the installation row like production does, but reports a fixed id for assertions.
    getInstance: async () => {
      await getOrCreateInstance(db.db, 'Test Cloud');
      return { instanceId: '0193a8f2-6d4c-7c1e-9a3b-5f2e8d1c4b7a', name: 'Test Cloud' };
    },
  });
  if (options.ready !== false) await app.ready();
  return {
    app,
    db,
    files,
    realtime,
    resetLinks,
    invitations,
    appApprovals,
    close: async () => {
      await app.close();
      await db.close();
      rmSync(blobRoot, { recursive: true, force: true });
    },
  };
}

/**
 * Each simulated client gets its own IP (via a trusted proxy header), so
 * per-IP rate limits only trip in the test that's about them.
 */
export const randomIp = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

export interface CallOptions {
  token?: string;
  cookie?: string;
  origin?: string | null;
  body?: unknown;
  ip?: string;
}

/**
 * Makes a request. Browser-style (cookie) calls send this installation's
 * Origin by default; pass `origin: null` to omit it, or another value to
 * simulate a cross-site request.
 */
export function call(
  h: Harness,
  method: NonNullable<InjectOptions['method']>,
  url: string,
  opts: CallOptions = {},
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = { 'x-forwarded-for': opts.ip ?? randomIp() };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN;
  const request: InjectOptions = { method, url: `/api/v1${url}`, headers };
  if (opts.cookie) request.cookies = { cloud_session: opts.cookie };
  if (opts.body !== undefined) request.payload = opts.body as NonNullable<InjectOptions['payload']>;
  return h.app.inject(request);
}

export const uniqueEmail = (name = 'user') => `${name}+${randomUUID().slice(0, 8)}@example.test`;

/** Creates a user through the admin API and returns their email. */
export async function createUser(h: Harness, adminToken: string, name = 'user') {
  const email = uniqueEmail(name);
  const res = await call(h, 'POST', '/admin/users', {
    token: adminToken,
    body: { email, displayName: name, password: PASSWORD },
  });
  if (res.statusCode !== 201) throw new Error(`createUser failed: ${res.body}`);
  return { email, id: res.json<{ id: string }>().id };
}

export async function login(h: Harness, email: string, password = PASSWORD) {
  const res = await call(h, 'POST', '/auth/login', { body: { email, password } });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
  return res.json<AuthResult>();
}

/**
 * An administrator for tests that don't exercise first-run setup. It's
 * inserted directly, because setup can only happen once per database.
 */
export async function createAdmin(h: Harness) {
  const { withSystem, schema } = await import('@keepbox/db');
  const { hashPassword } = await import('../src/modules/identity/crypto.ts');
  const { createPersonalSpace } = await import('../src/modules/authz/spaces.ts');
  const email = uniqueEmail('admin');
  await withSystem(h.db.db, async (tx) => {
    const [u] = await tx
      .insert(schema.users)
      .values({ email, displayName: 'Admin', isAdmin: true })
      .returning({ id: schema.users.id });
    await tx
      .insert(schema.passwordCredentials)
      .values({ userId: u!.id, hash: await hashPassword(PASSWORD) });
    await createPersonalSpace(tx, u!.id, 'Admin');
  });
  return login(h, email);
}
