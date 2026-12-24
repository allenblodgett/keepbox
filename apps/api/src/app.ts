import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import {
  API_VERSIONS,
  DiscoverySchema,
  HealthSchema,
  ReadinessSchema,
  type Problem,
} from '@keepbox/contracts';
import type { ResourceTokens } from '@keepbox/authz';
import { schema, withSystem, type Database, type InstanceInfo, type Listen } from '@keepbox/db';
import type { FilesService, ShareLinks, UploadSessions } from '@keepbox/files';
import type { Logger } from '@keepbox/logger';
import Fastify, { type FastifyBaseLogger, type FastifyError } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import pkg from '../package.json' with { type: 'json' };
import { registerAuth, registerCors } from './auth.ts';
import { authzRoutes } from './modules/authz/routes.ts';
import { filesRoutes } from './modules/files/routes.ts';
import { syncRoutes } from './modules/files/sync-routes.ts';
import { extractRoutes } from './modules/files/extract-routes.ts';
import { ArchiveExtractor, SyncFeed } from '@keepbox/files';
import { uploadRoutes } from './modules/files/uploads-routes.ts';
import { sharingRoutes } from './modules/sharing/routes.ts';
import { storageAdminRoutes } from './modules/admin/storage-routes.ts';
import { peopleAdminRoutes } from './modules/admin/people-routes.ts';
import { mailAdminRoutes } from './modules/admin/mail-routes.ts';
import { updateAdminRoutes, type UpdaterDirs } from './modules/admin/update-routes.ts';
import { playbackRoutes } from './modules/playback/routes.ts';
import { mediaRoutes } from './modules/media/routes.ts';
import { peopleRoutes } from './modules/media/people-routes.ts';
import { albumLinkRoutes } from './modules/media/album-link-routes.ts';
import { officeRoutes } from './modules/office/routes.ts';
import { OfficeService } from './modules/office/service.ts';
import { Renderer } from '@keepbox/media';
import { FileThumbnails, thumbnailRoutes } from './modules/files/thumbnails.ts';
import { RealtimeHub } from './modules/realtime/hub.ts';
import { CommentsService } from './modules/comments/service.ts';
import { commentsRoutes } from './modules/comments/routes.ts';
import { NotificationsService } from '@keepbox/notifications';
import { notificationsRoutes } from './modules/notifications/routes.ts';
import { ActivityService } from './modules/activity/service.ts';
import { activityRoutes } from './modules/activity/routes.ts';
import { PresenceService } from './modules/presence/service.ts';
import { PagesService } from './modules/pages/service.ts';
import { pagesRoutes } from './modules/pages/routes.ts';
import { presenceRoutes } from './modules/presence/routes.ts';
import { realtimeRoutes } from './modules/realtime/routes.ts';
import { People, type MediaLibrary } from '@keepbox/media';
import type { Mailer } from '@keepbox/mail';
import { identityRoutes } from './modules/identity/routes.ts';
import type { IdentityService } from './modules/identity/service.ts';
import { SsoService } from './modules/identity/sso.ts';
import { ssoRoutes } from './modules/identity/sso-routes.ts';
import { DirectoryService } from './modules/identity/directory.ts';
import { directoryRoutes } from './modules/identity/directory-routes.ts';
import { AccessTokens } from './modules/identity/tokens.ts';
import { tokenRoutes } from './modules/identity/token-routes.ts';
import { WebhookService } from '@keepbox/webhooks';
import { OAuthService } from './modules/identity/oauth.ts';
import { oauthRoutes } from './modules/identity/oauth-routes.ts';
import { mcpRoutes } from './modules/mcp/server.ts';
import { ExtensionService } from './modules/extensions/service.ts';
import { extensionRoutes } from './modules/extensions/routes.ts';
import { webhookRoutes } from './modules/integrations/webhook-routes.ts';
import { ClientLoginService } from './modules/identity/client-login.ts';
import { clientLoginRoutes } from './modules/identity/client-login-routes.ts';

export interface AppDeps {
  logger: Logger;
  publicUrl: string;
  /** Seals storage credentials (CLOUD-38). */
  appSecret: string;
  /** Folders admins may put storage pools in (STORAGE_LOCAL_ALLOWED_ROOTS); empty = any non-system folder. */
  localStorageRoots?: string[];
  instanceName: string;
  mailer: Mailer;
  media: MediaLibrary;
  /** Named readiness probes, e.g. `{ postgres: () => ping(db) }`. Each throws on failure. */
  readinessChecks: Record<string, () => Promise<void>>;
  getInstance: () => Promise<InstanceInfo>;
  db: Database;
  files: FilesService;
  uploads: UploadSessions;
  links: ShareLinks;
  identity: IdentityService;
  resourceTokens: ResourceTokens;
  /** Office documents (CLOUD-28); built from the other deps when not given (tests pass a fake fetch). */
  office?: OfficeService;
  /** Renders file thumbnails (tests may share one). */
  renderer?: Renderer;
  /** Where file thumbnails are cached (default: the system temp folder). */
  thumbnailCacheDir?: string;
  /** LISTEN on a Postgres channel (DbHandle.listen); without it the realtime channel only hears `hub.notify`. */
  listen?: Listen;
  /** The realtime hub (CLOUD-46); built from `db` and `listen` when not given. */
  realtime?: RealtimeHub;
  /** Single sign-on (CLOUD-15); built from the other deps when not given. */
  sso?: SsoService;
  /** Peers allowed to set X-Forwarded-For (see config TRUST_PROXY). */
  trustProxy?: string;
  /** The Linux installer's updater (Admin → Updates); unset where the server can't update itself. */
  updater?: UpdaterDirs | undefined;
}

export async function buildApp(deps: AppDeps) {
  // Typed as Fastify's base logger so plugins see the default instance type.
  const loggerInstance: FastifyBaseLogger = deps.logger;
  const app = Fastify({
    loggerInstance,
    genReqId: () => crypto.randomUUID(),
    trustProxy: deps.trustProxy ?? 'loopback,uniquelocal',
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // RFC 9457 problem details for every error (ADR-0009).
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    const status =
      typeof error.statusCode === 'number' && error.statusCode >= 400 ? error.statusCode : 500;
    // Unexpected failures (500) are logged and hidden. Deliberate errors keep
    // their message, including 5xx ones like 507 Insufficient Storage.
    const unexpected = status === 500;
    if (unexpected) request.log.error({ err: error }, 'request failed');
    const problem: Problem = {
      type: 'about:blank',
      title: unexpected ? 'Internal Server Error' : error.message,
      status,
      instance: request.url,
    };
    return reply.code(status).type('application/problem+json').send(problem);
  });
  app.setNotFoundHandler((request, reply) => {
    const problem: Problem = {
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      instance: request.url,
    };
    return reply.code(404).type('application/problem+json').send(problem);
  });

  await app.register(cookie);
  // Applied per route via `config.rateLimit` (credential endpoints).
  await app.register(rateLimit, { global: false });
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'Keepbox API', version: pkg.version },
      servers: [{ url: deps.publicUrl }],
      components: {
        securitySchemes: {
          session: { type: 'apiKey', in: 'cookie', name: 'cloud_session' },
          bearer: { type: 'http', scheme: 'bearer' },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  // Declared before any route, so every route is checked for an auth declaration.
  const cookies = registerAuth(app, { identity: deps.identity, publicUrl: deps.publicUrl });
  registerCors(app);
  // Single sign-on (CLOUD-15). Plain-http providers only outside production.
  const sso =
    deps.sso ??
    new SsoService(deps.db, deps.identity, deps.logger.child({ module: 'sso' }), {
      appSecret: deps.appSecret,
      publicUrl: deps.publicUrl,
      allowHttp: new URL(deps.publicUrl).protocol === 'http:',
    });
  // LDAP / Active Directory (CLOUD-16). Plain ldap:// only outside production.
  const directories = new DirectoryService(
    deps.db,
    deps.identity,
    deps.logger.child({ module: 'directory' }),
    { appSecret: deps.appSecret, allowPlain: new URL(deps.publicUrl).protocol === 'http:' },
  );
  await app.register(identityRoutes(deps.identity, cookies, sso, directories), {
    prefix: '/api/v1',
  });
  await app.register(directoryRoutes(directories, sso), { prefix: '/api/v1' });
  // Access tokens and service accounts (CLOUD-52).
  await app.register(tokenRoutes(new AccessTokens(deps.db)), { prefix: '/api/v1' });
  // OAuth for apps and MCP clients (CLOUD-56).
  const oauth = new OAuthService(deps.db, deps.publicUrl);
  await app.register(oauthRoutes(oauth, deps.db), { prefix: '/api/v1' });
  app.get(
    '/.well-known/oauth-authorization-server',
    {
      config: { auth: 'public' },
      schema: { tags: ['discovery'], summary: 'OAuth authorization server metadata (RFC 8414)' },
    },
    async (_request, reply) => {
      const [inst] = await withSystem(deps.db, (tx) =>
        tx.select({ on: schema.instance.oauthDynamicRegistration }).from(schema.instance),
      );
      return reply
        .header('access-control-allow-origin', '*')
        .send(oauth.metadata(inst?.on ?? true));
    },
  );
  // Extensions (CLOUD-55).
  await app.register(extensionRoutes(new ExtensionService(deps.db, oauth, deps.publicUrl)), {
    prefix: '/api/v1',
  });
  // The MCP server for AI assistants (CLOUD-54), at /mcp.
  await app.register(
    mcpRoutes({
      db: deps.db,
      identity: deps.identity,
      publicUrl: deps.publicUrl,
      instanceName: async () => (await deps.getInstance()).name,
    }),
  );
  // Webhooks (CLOUD-53).
  await app.register(webhookRoutes(new WebhookService(deps.db, deps.appSecret)), {
    prefix: '/api/v1',
  });
  // Desktop and mobile apps sign in through the browser (CLOUD-39).
  await app.register(
    clientLoginRoutes(
      new ClientLoginService(deps.db, deps.identity, {
        appSecret: deps.appSecret,
        publicUrl: deps.publicUrl,
      }),
      deps.getInstance,
    ),
    { prefix: '/api/v1' },
  );
  await app.register(ssoRoutes(sso, cookies, deps.publicUrl), { prefix: '/api/v1' });
  await app.register(authzRoutes(deps.db, deps.resourceTokens), { prefix: '/api/v1' });
  await app.register(filesRoutes(deps.files), { prefix: '/api/v1' });
  await app.register(syncRoutes(new SyncFeed(deps.db)), { prefix: '/api/v1' });
  await app.register(extractRoutes(new ArchiveExtractor(deps.db, deps.files)), {
    prefix: '/api/v1',
  });
  await app.register(uploadRoutes(deps.db, deps.files, deps.uploads), { prefix: '/api/v1' });
  await app.register(sharingRoutes(deps.db, deps.files, deps.links, deps.publicUrl), {
    prefix: '/api/v1',
  });
  await app.register(peopleAdminRoutes(deps.db), { prefix: '/api/v1' });
  await app.register(mediaRoutes(deps.media, deps.files.pools), { prefix: '/api/v1' });
  // Playback links for AirPlay: signed, per item, 12 hours.
  await app.register(
    playbackRoutes({
      media: deps.media,
      files: deps.files,
      appSecret: deps.appSecret,
      publicUrl: deps.publicUrl,
    }),
    { prefix: '/api/v1' },
  );
  await app.register(peopleRoutes(new People(deps.db, deps.files.pools)), { prefix: '/api/v1' });
  await app.register(albumLinkRoutes(deps.db, deps.links, deps.media, deps.files.pools), {
    prefix: '/api/v1',
  });
  const office =
    deps.office ??
    new OfficeService(deps.db, deps.files, {
      appSecret: deps.appSecret,
      publicUrl: deps.publicUrl,
    });
  await app.register(officeRoutes(office, deps.links, deps.files), { prefix: '/api/v1' });
  // Thumbnails for Files (CLOUD-59): photos, video frames, document pages via the office server.
  const renderer = deps.renderer ?? new Renderer();
  if (!deps.renderer) app.addHook('onClose', () => renderer.close());
  const thumbnails = new FileThumbnails(deps.files, renderer, {
    ...(deps.thumbnailCacheDir && { cacheDir: deps.thumbnailCacheDir }),
    officeUrl: async () => {
      const settings = await office.settings();
      return settings?.enabled ? settings.serverUrl : null;
    },
    log: deps.logger.child({ module: 'thumbnails' }),
  });
  await app.register(thumbnailRoutes(thumbnails), { prefix: '/api/v1' });
  const realtime =
    deps.realtime ??
    new RealtimeHub(deps.db, deps.listen, deps.logger.child({ module: 'realtime' }));
  app.addHook('onReady', () => realtime.start());
  app.addHook('preClose', () => realtime.stop());
  await app.register(realtimeRoutes(realtime), { prefix: '/api/v1' });
  await app.register(commentsRoutes(new CommentsService(deps.db)), { prefix: '/api/v1' });
  await app.register(notificationsRoutes(new NotificationsService(deps.db)), {
    prefix: '/api/v1',
  });
  await app.register(activityRoutes(new ActivityService(deps.db)), { prefix: '/api/v1' });
  await app.register(pagesRoutes(new PagesService(deps.db)), { prefix: '/api/v1' });
  await app.register(presenceRoutes(realtime, new PresenceService(deps.db)), { prefix: '/api/v1' });
  await app.register(mailAdminRoutes(deps.db, deps.mailer, deps.appSecret, deps.instanceName), {
    prefix: '/api/v1',
  });
  await app.register(updateAdminRoutes(deps.updater), { prefix: '/api/v1' });
  await app.register(
    storageAdminRoutes(deps.db, deps.files.pools, deps.appSecret, deps.getInstance, {
      allowedRoots: deps.localStorageRoots ?? [],
    }),
    {
      prefix: '/api/v1',
    },
  );

  app.get(
    '/healthz',
    { config: { auth: 'public' }, schema: { hide: true, response: { 200: HealthSchema } } },
    () => ({
      status: 'ok' as const,
    }),
  );

  app.get(
    '/readyz',
    {
      config: { auth: 'public' },
      schema: { hide: true, response: { 200: ReadinessSchema, 503: ReadinessSchema } },
    },
    async (_request, reply) => {
      const entries = await Promise.all(
        Object.entries(deps.readinessChecks).map(async ([name, check]) => {
          try {
            await check();
            return [name, 'ok'] as const;
          } catch (err) {
            app.log.warn({ err, check: name }, 'readiness check failed');
            return [name, 'failing'] as const;
          }
        }),
      );
      const checks = Object.fromEntries(entries);
      const ready = entries.every(([, state]) => state === 'ok');
      return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'not_ready', checks });
    },
  );

  app.get(
    '/.well-known/cloud-configuration',
    {
      config: { auth: 'public' },
      schema: {
        tags: ['discovery'],
        summary: 'Installation discovery document for multi-server clients',
        response: { 200: DiscoverySchema },
      },
    },
    async () => {
      const instance = await deps.getInstance();
      const providers = await sso.enabledProviders();
      return {
        instanceId: instance.instanceId,
        name: instance.name,
        publicUrl: deps.publicUrl,
        apiBaseUrl: new URL('/api/v1', deps.publicUrl).toString(),
        apiVersions: [...API_VERSIONS],
        serverVersion: pkg.version,
        // What this installation actually offers, for apps choosing how to sign in.
        authMethods: [
          'local' as const,
          ...(providers.length ? (['oidc'] as const) : []),
          ...((await directories.enabledCount()) ? (['ldap'] as const) : []),
        ],
        ssoProviders: providers,
        clientLoginUrl: new URL('/api/v1/auth/client-login', deps.publicUrl).toString(),
        realtimeUrl: new URL('/api/v1/realtime', deps.publicUrl).toString(),
        mcpUrl: new URL('/mcp', deps.publicUrl).toString(),
      };
    },
  );

  app.get('/api/v1/openapi.json', { config: { auth: 'public' }, schema: { hide: true } }, () =>
    app.swagger(),
  );

  return app;
}
