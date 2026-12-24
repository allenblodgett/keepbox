import type { FilesService, ShareLinks } from '@keepbox/files';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requestMeta, requireAuth } from '../../auth.ts';
import { HttpError } from '../../http-error.ts';
import { NodeSchema, nodeDto } from '../files/routes.ts';
import { SESSION_COOKIE } from '../sharing/routes.ts';
import {
  decodeUtf7,
  LockMismatchError,
  OFFICE_TYPES,
  type OfficeActor,
  type OfficeService,
} from './service.ts';

const SettingsSchema = z
  .object({
    configured: z.boolean(),
    serverUrl: z.string().nullable(),
    discoveryUrl: z.string().nullable(),
    wopiUrl: z.string().nullable(),
    /** Set up by an administrator, or bundled with the installation (OFFICE_URL). */
    source: z.enum(['admin', 'installation']).nullable(),
    /** Format of new documents. */
    newFormat: z.enum(['ooxml', 'odf']).nullable(),
    enabled: z.boolean(),
    formats: z.number(),
    proofKeys: z.boolean(),
    lastCheck: z
      .object({ at: z.iso.datetime(), ok: z.boolean(), error: z.string().nullable() })
      .nullable(),
  })
  .meta({ id: 'OfficeSettings' });

const SessionSchema = z.object({
  url: z.string(),
  accessToken: z.string(),
  accessTokenTtl: z.number(),
  mode: z.enum(['edit', 'view']),
  name: z.string(),
});

const HttpUrl = z
  .string()
  .trim()
  .url()
  .refine((u) => /^https?:\/\//.test(u), 'Use an http(s) URL');

/**
 * Office documents (CLOUD-28): the WOPI host endpoints the office server
 * calls (`/api/v1/wopi/…`), "open in editor" for people and share links,
 * and Admin → Office.
 */
export function officeRoutes(office: OfficeService, links: ShareLinks, files: FilesService) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const admin = { config: { auth: 'admin' as const } };
    const uid = (r: FastifyRequest) => requireAuth(r).user.id;

    const settingsDto = async () => {
      const s = await office.settings();
      return {
        configured: !!s,
        serverUrl: s?.serverUrl ?? null,
        discoveryUrl: s?.discoveryUrl ?? null,
        wopiUrl: s?.wopiUrl ?? null,
        source: s?.source ?? null,
        newFormat: s?.newFormat ?? null,
        enabled: s?.enabled ?? false,
        formats: Object.keys(s?.discovery?.actions ?? {}).length,
        proofKeys: !!s?.discovery?.proofKey,
        lastCheck: s?.lastCheck
          ? { at: s.lastCheck.at.toISOString(), ok: s.lastCheck.ok, error: s.lastCheck.error }
          : null,
      };
    };

    // ---- Admin → Office ---------------------------------------------------------
    app.get(
      '/admin/office',
      { ...admin, schema: { tags: ['admin'], response: { 200: SettingsSchema } } },
      settingsDto,
    );
    app.put(
      '/admin/office',
      {
        ...admin,
        schema: {
          tags: ['admin'],
          summary: 'Connect an office server (its WOPI discovery is checked first)',
          body: z.object({
            serverUrl: HttpUrl,
            discoveryUrl: HttpUrl.nullable().optional(),
            wopiUrl: HttpUrl.nullable().optional(),
            enabled: z.boolean().optional(),
          }),
          response: { 200: SettingsSchema },
        },
      },
      async (request) => {
        await office.configure(uid(request), request.body);
        return settingsDto();
      },
    );
    app.delete(
      '/admin/office',
      { ...admin, schema: { tags: ['admin'] } },
      async (request, reply) => {
        await office.configure(uid(request), null);
        return reply.code(204).send();
      },
    );
    app.post(
      '/admin/office/check',
      { ...admin, schema: { tags: ['admin'], response: { 200: SettingsSchema } } },
      async () => {
        await office.check();
        return settingsDto();
      },
    );

    app.put(
      '/admin/office/format',
      {
        ...admin,
        schema: {
          tags: ['admin'],
          summary: 'Format of new documents: Microsoft Office (ooxml) or OpenDocument (odf)',
          body: z.object({ format: z.enum(['ooxml', 'odf']) }),
          response: { 200: SettingsSchema },
        },
      },
      async (request) => {
        await office.setNewFormat(uid(request), request.body.format);
        return settingsDto();
      },
    );

    // ---- New documents, templates, recent (CLOUD-29) ----------------------------
    app.post(
      '/office/documents',
      {
        ...user,
        schema: {
          tags: ['office'],
          summary: 'Create a document, spreadsheet or presentation (blank or from a template)',
          body: z.object({
            spaceId: z.uuid(),
            parentId: z.uuid().nullable().default(null),
            kind: z.enum(['document', 'spreadsheet', 'presentation']).optional(),
            templateId: z.uuid().optional(),
            name: z.string().trim().max(200).optional(),
          }),
          response: { 201: NodeSchema },
        },
      },
      async (request, reply) => {
        const node = await office.newDocument(uid(request), request.body);
        return reply.code(201).send(nodeDto(node));
      },
    );
    app.get(
      '/office/templates',
      {
        ...user,
        schema: {
          tags: ['office'],
          summary:
            'Templates: documents in a “Templates” folder at the top of this library or your own',
          querystring: z.object({ spaceId: z.uuid().optional() }),
          response: {
            200: z.array(z.object({ id: z.uuid(), name: z.string(), spaceId: z.uuid() })),
          },
        },
      },
      (request) => office.templates(uid(request), request.query.spaceId ?? null),
    );
    app.get(
      '/office/recent',
      {
        ...user,
        schema: {
          tags: ['office'],
          summary: 'Recently changed documents, spreadsheets and presentations you can open',
          response: { 200: z.array(NodeSchema) },
        },
      },
      async (request) =>
        (await files.recent(uid(request), [...OFFICE_TYPES], 50)).map((n) => nodeDto(n)),
    );

    // ---- Opening documents ------------------------------------------------------
    const Capabilities = z.object({
      enabled: z.boolean(),
      edit: z.array(z.string()),
      view: z.array(z.string()),
    });
    app.get(
      '/office/capabilities',
      {
        ...user,
        schema: {
          tags: ['office'],
          summary: 'Which file types open in the office editor',
          response: { 200: Capabilities },
        },
      },
      () => office.capabilities(),
    );
    app.post(
      '/office/sessions',
      {
        ...user,
        schema: {
          tags: ['office'],
          summary: 'Open a file in the office editor (edit if you may, otherwise view)',
          body: z.object({ nodeId: z.uuid(), lang: z.string().max(20).optional() }),
          response: { 200: SessionSchema },
        },
      },
      (request) =>
        office.openSession({ userId: uid(request) }, request.body.nodeId, {
          ip: requestMeta(request).ip,
          ...(request.body.lang && { lang: request.body.lang }),
        }),
    );

    const pub = {
      config: { auth: 'public' as const, rateLimit: { max: 120, timeWindow: '1 minute' } },
    };
    const tokenParam = z.object({ token: z.string().min(20).max(100) });
    const visitor = async (request: FastifyRequest<{ Params: { token: string } }>) => {
      const session =
        (request.headers['x-link-session'] as string | undefined) ??
        request.cookies[SESSION_COOKIE];
      const link = await links.access(request.params.token, session);
      if (link.resourceType !== 'files.node' || link.scope === 'upload') {
        throw new HttpError(404, 'Not Found');
      }
      return link;
    };
    app.get(
      '/public/links/:token/office',
      { ...pub, schema: { tags: ['public'], params: tokenParam, response: { 200: Capabilities } } },
      async (request) => {
        await visitor(request);
        return office.capabilities();
      },
    );
    app.post(
      '/public/links/:token/office',
      {
        ...pub,
        schema: {
          tags: ['public'],
          summary: 'Open a shared file in the office editor (edit links can edit)',
          params: tokenParam,
          body: z.object({ nodeId: z.uuid(), lang: z.string().max(20).optional() }),
          response: { 200: SessionSchema },
        },
      },
      async (request) => {
        const link = await visitor(request);
        return office.openSession({ linkId: link.id }, request.body.nodeId, {
          ip: requestMeta(request).ip,
          ...(request.body.lang && { lang: request.body.lang }),
        });
      },
    );

    // ---- WOPI (called by the office server) -------------------------------------
    const wopi = {
      config: { auth: 'public' as const, rateLimit: { max: 3000, timeWindow: '1 minute' } },
    };
    const fileParam = z.object({ id: z.uuid() });
    const tokenQuery = z.object({ access_token: z.string().max(4000).optional() }).loose();

    /** Who the office server acts for, after checking the token and (if any) the proof. */
    const caller = async (
      request: FastifyRequest<{ Params: { id: string } }>,
    ): Promise<OfficeActor> => {
      const token = (request.query as { access_token?: string }).access_token;
      const actor = office.verifyToken(token, request.params.id);
      await office.verifyProof(request.headers, token!, request.url);
      return actor;
    };
    /** WOPI errors: the status code is the answer; 409s carry the current lock. */
    const answer = async (reply: FastifyReply, run: () => Promise<unknown>) => {
      try {
        return await run();
      } catch (err) {
        if (err instanceof LockMismatchError) {
          return reply.code(409).header('x-wopi-lock', err.currentLock).send();
        }
        const cool = (err as { cool?: number }).cool;
        if (cool) return reply.code(409).send({ COOLStatusCode: cool });
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 409) return reply.code(409).send({ COOLStatusCode: 1010 });
        throw err;
      }
    };

    app.get(
      '/wopi/files/:id',
      {
        ...wopi,
        schema: {
          tags: ['wopi'],
          summary: 'CheckFileInfo',
          params: fileParam,
          querystring: tokenQuery,
        },
      },
      async (request) => office.checkFileInfo(await caller(request), request.params.id),
    );

    app.get(
      '/wopi/files/:id/contents',
      {
        ...wopi,
        schema: { tags: ['wopi'], summary: 'GetFile', params: fileParam, querystring: tokenQuery },
      },
      async (request, reply) => {
        const opened = await office.getFile(await caller(request), request.params.id);
        void reply
          .header('content-type', 'application/octet-stream')
          .header('content-length', opened.version.sizeBytes)
          .header('x-wopi-itemversion', opened.version.id)
          .header('cache-control', 'no-store');
        return reply.send(opened.stream.body);
      },
    );

    // Bodies (file contents) are streamed, never parsed.
    void app.register((scope: FastifyInstance, _o: unknown, next: () => void) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', (_request, _payload, cb) => cb(null));
      const s = scope.withTypeProvider<ZodTypeProvider>();
      const header = (r: FastifyRequest, name: string) => {
        const v = r.headers[name];
        return typeof v === 'string' ? v : undefined;
      };

      s.post(
        '/wopi/files/:id/contents',
        {
          ...wopi,
          bodyLimit: Number.MAX_SAFE_INTEGER,
          schema: {
            tags: ['wopi'],
            summary: 'PutFile',
            params: fileParam,
            querystring: tokenQuery,
          },
        },
        async (request, reply) =>
          answer(reply, async () => {
            const actor = await caller(request);
            const length = header(request, 'content-length');
            const saved = await office.putFile(actor, request.params.id, request.raw, {
              ...(header(request, 'x-wopi-lock') !== undefined && {
                lock: header(request, 'x-wopi-lock')!,
              }),
              ...(header(request, 'x-cool-wopi-timestamp') && {
                coolTimestamp: header(request, 'x-cool-wopi-timestamp')!,
              }),
              ...(length !== undefined && { size: Number(length) }),
            });
            return reply
              .header('x-wopi-itemversion', saved.version)
              .send({ LastModifiedTime: saved.lastModified });
          }),
      );

      s.post(
        '/wopi/files/:id',
        {
          ...wopi,
          bodyLimit: Number.MAX_SAFE_INTEGER,
          schema: {
            tags: ['wopi'],
            summary:
              'LOCK, GET_LOCK, REFRESH_LOCK, UNLOCK, RENAME_FILE, PUT_RELATIVE, PUT_USER_INFO',
            params: fileParam,
            querystring: tokenQuery,
          },
        },
        async (request, reply) =>
          answer(reply, async () => {
            const actor = await caller(request);
            const op = header(request, 'x-wopi-override')?.toUpperCase();
            const id = request.params.id;
            switch (op) {
              case 'LOCK':
              case 'GET_LOCK':
              case 'REFRESH_LOCK':
              case 'UNLOCK': {
                const lock = await office.lock(
                  actor,
                  id,
                  op,
                  header(request, 'x-wopi-lock'),
                  header(request, 'x-wopi-oldlock'),
                );
                return reply.header('x-wopi-lock', lock).code(200).send();
              }
              case 'RENAME_FILE': {
                const requested = header(request, 'x-wopi-requestedname');
                if (!requested) throw new HttpError(400, 'Missing X-WOPI-RequestedName');
                return reply.send(
                  await office.rename(
                    actor,
                    id,
                    decodeUtf7(requested),
                    header(request, 'x-wopi-lock'),
                  ),
                );
              }
              case 'PUT_RELATIVE': {
                const suggested = header(request, 'x-wopi-suggestedtarget');
                const relative = header(request, 'x-wopi-relativetarget');
                return reply.send(
                  await office.putRelative(actor, id, request.raw, {
                    ...(suggested && { suggested: decodeUtf7(suggested) }),
                    ...(relative && { relative: decodeUtf7(relative) }),
                    overwrite: header(request, 'x-wopi-overwriterelativetarget') === 'true',
                  }),
                );
              }
              case 'PUT_USER_INFO':
                return reply.code(200).send();
              default:
                return reply.code(501).send();
            }
          }),
      );
      next();
    });

    done();
  };
}
