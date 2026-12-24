import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { HttpError } from '../../http-error.ts';
import type { ExtensionService } from './service.ts';

const Contribution = z.object({
  extensionId: z.string(),
  extensionName: z.string(),
  origin: z.string(),
  kind: z.enum(['fileHandler', 'itemAction', 'sidebarPanel']),
  id: z.string(),
  title: z.string(),
  url: z.string(),
  appliesTo: z.enum(['files', 'folders', 'both']),
  multiple: z.boolean(),
  extensions: z.array(z.string()),
  mimeTypes: z.array(z.string()),
});
const Manifest = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  publisher: z.object({ name: z.string(), url: z.string().optional() }).optional(),
  scopes: z.array(z.string()),
});
const Extension = z.object({
  id: z.uuid(),
  extensionId: z.string(),
  manifestUrl: z.string(),
  origin: z.string(),
  version: z.string(),
  enabled: z.boolean(),
  manifest: Manifest,
  contributions: z.array(Contribution),
  createdAt: z.iso.datetime(),
});
const Token = z.object({
  accessToken: z.string(),
  expiresAt: z.iso.datetime(),
  scopes: z.array(z.string()),
});
const Source = z.object({ url: z.url(), allowPrivate: z.boolean().default(false) });

/** Extensions (CLOUD-55). */
export function extensionRoutes(extensions: ExtensionService) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const tags = ['extensions'];
    const admin = { config: { auth: 'admin' as const } };
    const id = z.object({ id: z.uuid() });
    const manifestDto = (m: z.infer<typeof Manifest>) => ({
      id: m.id,
      name: m.name,
      version: m.version,
      description: m.description,
      ...(m.publisher && { publisher: m.publisher }),
      scopes: m.scopes,
    });

    // ---- administration ----
    app.post(
      '/admin/extensions/preview',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Fetch and check a manifest before installing',
          body: Source,
          response: {
            200: z.object({
              manifest: Manifest,
              origin: z.string(),
              contributions: z.array(Contribution),
            }),
          },
        },
      },
      async (request) => {
        const p = await extensions.preview(request.body.url, request.body.allowPrivate);
        return {
          manifest: manifestDto(p.manifest),
          origin: p.origin,
          contributions: p.contributions,
        };
      },
    );
    app.get(
      '/admin/extensions',
      { ...admin, schema: { tags, response: { 200: z.array(Extension) } } },
      async () => {
        const all = await extensions.contributions();
        return (await extensions.list()).map((e) => ({
          id: e.id,
          extensionId: e.extensionId,
          manifestUrl: e.manifestUrl,
          origin: e.origin,
          version: e.version,
          enabled: e.enabled,
          manifest: manifestDto(e.manifest),
          contributions: all.filter((c) => c.extensionId === e.id),
          createdAt: e.createdAt.toISOString(),
        }));
      },
    );
    app.post(
      '/admin/extensions',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Install an extension',
          body: Source,
          response: { 201: z.object({ id: z.uuid() }) },
        },
      },
      async (request, reply) => {
        const row = await extensions.install(
          requireAuth(request).user.id,
          request.body.url,
          request.body.allowPrivate,
        );
        return reply.code(201).send({ id: row.id });
      },
    );
    app.patch(
      '/admin/extensions/:id',
      { ...admin, schema: { tags, params: id, body: z.object({ enabled: z.boolean() }) } },
      async (request, reply) => {
        await extensions.setEnabled(
          requireAuth(request).user.id,
          request.params.id,
          request.body.enabled,
        );
        return reply.code(204).send();
      },
    );
    app.post(
      '/admin/extensions/:id/update',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Fetch the manifest again and apply it',
          params: id,
          response: { 200: z.object({ version: z.string(), addedScopes: z.array(z.string()) }) },
        },
      },
      (request) => extensions.update(requireAuth(request).user.id, request.params.id),
    );
    app.delete(
      '/admin/extensions/:id',
      { ...admin, schema: { tags, params: id } },
      async (request, reply) => {
        await extensions.uninstall(requireAuth(request).user.id, request.params.id);
        return reply.code(204).send();
      },
    );

    // ---- the web app hosting extensions (people, in the browser) ----
    const person = (request: FastifyRequest) => {
      const auth = requireAuth(request);
      if (auth.session.kind !== 'browser')
        throw new HttpError(403, 'Extensions run in the browser');
      return auth.user.id;
    };
    app.get(
      '/auth/extensions',
      {
        config: { auth: 'user' },
        schema: {
          tags,
          summary: 'What enabled extensions add',
          response: { 200: z.array(Contribution) },
        },
      },
      () => extensions.contributions(),
    );
    app.post(
      '/auth/extensions/:id/token',
      {
        config: { auth: 'user' },
        schema: {
          tags,
          summary: 'A short-lived token for an extension, or the scopes to approve first',
          params: id,
          response: {
            200: z.union([
              z.object({
                consentRequired: z.literal(true),
                scopes: z.array(z.string()),
                name: z.string(),
              }),
              Token.extend({ consentRequired: z.literal(false) }),
            ]),
          },
        },
      },
      (request) => extensions.token(person(request), request.params.id),
    );
    app.post(
      '/auth/extensions/:id/consent',
      {
        config: { auth: 'user' },
        schema: {
          tags,
          summary: 'Allow an extension, and get its first token',
          params: id,
          response: { 200: Token },
        },
      },
      (request) => extensions.consent(person(request), request.params.id),
    );
    done();
  };
}
