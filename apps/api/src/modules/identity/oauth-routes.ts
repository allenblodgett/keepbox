import { SCOPES } from '@keepbox/contracts';
import { schema, withSystem, type Database } from '@keepbox/db';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { HttpError } from '../../http-error.ts';
import { OAuthError, type OAuthService } from './oauth.ts';

const Params = z.object({
  response_type: z.string().max(50).optional(),
  client_id: z.string().max(100).optional(),
  redirect_uri: z.string().max(2000).optional(),
  scope: z.string().max(1000).optional(),
  state: z.string().max(1000).optional(),
  code_challenge: z.string().max(200).optional(),
  code_challenge_method: z.string().max(20).optional(),
  resource: z.string().max(2000).optional(),
});
const Client = z.object({
  id: z.uuid(),
  clientId: z.string(),
  name: z.string(),
  redirectUris: z.array(z.string()),
  confidential: z.boolean(),
  clientUri: z.string().nullable(),
  registration: z.enum(['admin', 'dynamic', 'extension']),
  disabled: z.boolean(),
  activeGrants: z.number(),
  lastUsedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

/** Basic client authentication (RFC 6749 §2.3.1: form-encoded id and secret). */
function basicAuth(request: FastifyRequest) {
  const m = /^Basic (.+)$/i.exec(request.headers.authorization ?? '');
  if (!m) return null;
  const decoded = Buffer.from(m[1]!, 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  if (i < 0) return null;
  const dec = (s: string) => decodeURIComponent(s.replace(/\+/g, ' '));
  return { id: dec(decoded.slice(0, i)), secret: dec(decoded.slice(i + 1)) };
}

function oauthError(reply: FastifyReply, err: unknown) {
  if (err instanceof OAuthError)
    return reply
      .code(err.status)
      .header('cache-control', 'no-store')
      .send({ error: err.code, error_description: err.message });
  throw err;
}

/** OAuth 2.1 endpoints (CLOUD-56). */
export function oauthRoutes(oauth: OAuthService, db: Database) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const tags = ['oauth'];

    // ---- what other sites' apps call: no cookies, any origin ----
    void app.register((scope: FastifyInstance, _o: unknown, next: () => void) => {
      scope.addContentTypeParser(
        'application/x-www-form-urlencoded',
        { parseAs: 'string', bodyLimit: 64 * 1024 },
        (_req, body, parsed) =>
          parsed(null, Object.fromEntries(new URLSearchParams(body as string))),
      );
      scope.addHook('onRequest', async (_request, reply) => {
        void reply.header('access-control-allow-origin', '*');
        void reply.header('access-control-allow-headers', 'authorization, content-type');
        void reply.header('access-control-allow-methods', 'POST, OPTIONS');
      });
      const open = { auth: 'public' as const, crossOrigin: true };
      for (const path of ['/oauth/token', '/oauth/revoke', '/oauth/register'])
        scope.options(path, { config: open, schema: { hide: true } }, (_r, reply) =>
          reply.code(204).send(),
        );

      const typed = scope.withTypeProvider<ZodTypeProvider>();
      typed.post(
        '/oauth/token',
        {
          config: { ...open, rateLimit: { max: 60, timeWindow: '1 minute' } },
          schema: {
            tags,
            summary:
              'Token endpoint: authorization_code (with PKCE) or refresh_token (form-encoded)',
            body: z.record(z.string(), z.string()),
          },
        },
        async (request, reply) => {
          try {
            const result = await oauth.token(request.body, basicAuth(request));
            return reply.header('cache-control', 'no-store').send(result);
          } catch (err) {
            return oauthError(reply, err);
          }
        },
      );
      typed.post(
        '/oauth/revoke',
        {
          config: { ...open, rateLimit: { max: 60, timeWindow: '1 minute' } },
          schema: {
            tags,
            summary: 'Revoke an access or refresh token (RFC 7009)',
            body: z.record(z.string(), z.string()),
          },
        },
        async (request, reply) => {
          try {
            await oauth.revokeToken(request.body, basicAuth(request));
            return reply.code(200).send({});
          } catch (err) {
            return oauthError(reply, err);
          }
        },
      );
      typed.post(
        '/oauth/register',
        {
          config: { ...open, rateLimit: { max: 10, timeWindow: '1 minute' } },
          schema: {
            tags,
            summary: 'Dynamic client registration (RFC 7591), for MCP clients',
            body: z.record(z.string(), z.unknown()),
          },
        },
        async (request, reply) => {
          try {
            return reply
              .code(201)
              .header('cache-control', 'no-store')
              .send(await oauth.register(request.body));
          } catch (err) {
            return oauthError(reply, err);
          }
        },
      );
      next();
    });

    // ---- the consent screen (people only, in the browser) ----
    const person = (request: FastifyRequest) => {
      const auth = requireAuth(request);
      if (auth.session.kind !== 'browser') throw new HttpError(403, 'Approve apps in the browser');
      return auth;
    };
    const Describe = z.object({
      client: z.object({
        name: z.string(),
        clientUri: z.string().nullable(),
        logoUri: z.string().nullable(),
        registration: z.enum(['admin', 'dynamic', 'extension']),
        redirectHost: z.string(),
      }),
      scopes: z.array(z.object({ name: z.string(), description: z.string() })),
      resource: z.enum(['api', 'mcp']),
      /** Set when the request can't go ahead: send the browser here (the app gets the error). */
      redirectError: z.string().nullable(),
    });
    app.post(
      '/auth/oauth/describe',
      {
        config: { auth: 'user' },
        schema: {
          tags,
          summary: 'What an app is asking for (consent screen)',
          body: Params,
          response: { 200: Describe },
        },
      },
      async (request) => {
        person(request);
        const d = await oauth.describe(request.body);
        const host = new URL(request.body.redirect_uri!);
        return {
          client: {
            name: d.client.name,
            clientUri: d.client.clientUri,
            logoUri: d.client.logoUri,
            registration: d.client.registration,
            redirectHost: host.protocol.startsWith('http') ? host.host : `${host.protocol}//`,
          },
          scopes: (d.scopes ?? []).map((s) => ({ name: s, description: SCOPES[s] })),
          resource: d.resource ? ('mcp' as const) : ('api' as const),
          redirectError: d.redirectError,
        };
      },
    );
    app.post(
      '/auth/oauth/decide',
      {
        config: { auth: 'user' },
        schema: {
          tags,
          summary: 'Allow or refuse an app; returns where to send the browser',
          body: z.object({
            params: Params,
            approve: z.boolean(),
            scopes: z.array(z.string()).max(20).optional(),
          }),
          response: { 200: z.object({ redirectTo: z.string() }) },
        },
      },
      async (request) => {
        const { user } = person(request);
        const { params, approve, scopes } = request.body;
        return { redirectTo: await oauth.decide(user.id, params, approve, scopes) };
      },
    );

    // ---- connected apps ----
    const Grant = z.object({
      id: z.uuid(),
      appName: z.string(),
      appUri: z.string().nullable(),
      registration: z.enum(['admin', 'dynamic', 'extension']),
      scopes: z.array(z.string()),
      resource: z.enum(['api', 'mcp']),
      createdAt: z.iso.datetime(),
      lastUsedAt: z.iso.datetime().nullable(),
    });
    app.get(
      '/auth/oauth/grants',
      {
        config: { auth: 'user' },
        schema: { tags, summary: 'Apps you’ve connected', response: { 200: z.array(Grant) } },
      },
      async (request) =>
        (await oauth.grantsOf(requireAuth(request).user.id)).map(({ grant, client }) => ({
          id: grant.id,
          appName: client.name,
          appUri: client.clientUri,
          registration: client.registration,
          scopes: grant.scopes,
          resource: grant.resource ? ('mcp' as const) : ('api' as const),
          createdAt: grant.createdAt.toISOString(),
          lastUsedAt: grant.lastUsedAt?.toISOString() ?? null,
        })),
    );
    app.delete(
      '/auth/oauth/grants/:id',
      {
        config: { auth: 'user' },
        schema: { tags, summary: 'Disconnect an app', params: z.object({ id: z.uuid() }) },
      },
      async (request, reply) => {
        await oauth.disconnect(requireAuth(request).user.id, request.params.id);
        return reply.code(204).send();
      },
    );

    // ---- administration ----
    const admin = { config: { auth: 'admin' as const } };
    const id = z.object({ id: z.uuid() });
    app.get(
      '/admin/oauth/clients',
      { ...admin, schema: { tags, summary: 'OAuth apps', response: { 200: z.array(Client) } } },
      async () =>
        (await oauth.listClients()).map((c) => ({
          id: c.id,
          clientId: c.clientId,
          name: c.name,
          redirectUris: c.redirectUris,
          confidential: c.secretHash !== null,
          clientUri: c.clientUri,
          registration: c.registration,
          disabled: c.disabled,
          activeGrants: c.activeGrants,
          lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
          createdAt: c.createdAt.toISOString(),
        })),
    );
    app.post(
      '/admin/oauth/clients',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Register an app (a confidential app’s secret is returned this once)',
          body: z.object({
            name: z.string().trim().min(1).max(100),
            redirectUris: z.array(z.string().trim().min(1).max(2000)).min(1).max(10),
            confidential: z.boolean().default(true),
            clientUri: z.url().nullable().default(null),
          }),
          response: {
            201: z.object({ clientId: z.string(), clientSecret: z.string().nullable() }),
          },
        },
      },
      async (request, reply) => {
        const { client, secret } = await oauth.createAdminClient(
          requireAuth(request).user.id,
          request.body,
        );
        return reply.code(201).send({ clientId: client.clientId, clientSecret: secret });
      },
    );
    app.patch(
      '/admin/oauth/clients/:id',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Turn an app off (ends its access) or on',
          params: id,
          body: z.object({ disabled: z.boolean() }),
        },
      },
      async (request, reply) => {
        await oauth.setClientDisabled(
          requireAuth(request).user.id,
          request.params.id,
          request.body.disabled,
        );
        return reply.code(204).send();
      },
    );
    app.delete(
      '/admin/oauth/clients/:id',
      { ...admin, schema: { tags, params: id } },
      async (request, reply) => {
        await oauth.deleteClient(requireAuth(request).user.id, request.params.id);
        return reply.code(204).send();
      },
    );
    const Settings = z.object({ dynamicRegistration: z.boolean() });
    app.get(
      '/admin/oauth/settings',
      { ...admin, schema: { tags, response: { 200: Settings } } },
      async () => {
        const [row] = await withSystem(db, (tx) => tx.select().from(schema.instance));
        return { dynamicRegistration: row?.oauthDynamicRegistration ?? true };
      },
    );
    app.put(
      '/admin/oauth/settings',
      { ...admin, schema: { tags, body: Settings, response: { 200: Settings } } },
      async (request) => {
        await withSystem(db, async (tx) => {
          const updated = await tx
            .update(schema.instance)
            .set({ oauthDynamicRegistration: request.body.dynamicRegistration })
            .returning({ on: schema.instance.oauthDynamicRegistration });
          if (!updated.length) throw new Error('The installation settings row is missing');
          await tx.insert(schema.auditEvents).values({
            action: 'oauth.settings.updated',
            actorUserId: requireAuth(request).user.id,
            resourceType: 'admin.instance',
            resourceId: null,
            details: request.body,
          });
        });
        return request.body;
      },
    );
    done();
  };
}
