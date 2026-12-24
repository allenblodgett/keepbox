import { elevated, schema, withPrincipal, type Database } from '@keepbox/db';
import type { FilesService, SessionStatus, UploadSession, UploadSessions } from '@keepbox/files';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { badRequest } from '../../http-error.ts';

const StatusSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    size: z.number(),
    chunkSize: z.number(),
    partCount: z.number(),
    received: z.array(z.number()),
    receivedBytes: z.number(),
    nextPart: z.number().nullable(),
    status: z.enum(['active', 'completing', 'completed', 'cancelled', 'expired', 'failed']),
    expiresAt: z.iso.datetime(),
  })
  .meta({ id: 'UploadSessionStatus' });

const statusDto = (s: SessionStatus) => ({
  id: s.session.id,
  name: s.session.name,
  size: s.session.sizeBytes,
  chunkSize: s.session.chunkSize,
  partCount: s.partCount,
  received: s.received,
  receivedBytes: s.receivedBytes,
  nextPart: s.nextPart,
  status: s.session.status,
  expiresAt: s.session.expiresAt.toISOString(),
});

const sessionDto = (s: UploadSession) => ({
  id: s.id,
  spaceId: s.spaceId,
  parentId: s.parentId,
  name: s.name,
  size: s.sizeBytes,
  createdAt: s.createdAt.toISOString(),
  expiresAt: s.expiresAt.toISOString(),
});

const UsageSchema = z
  .object({ used: z.number(), reserved: z.number(), quota: z.number().nullable() })
  .meta({ id: 'SpaceUsage' });

/**
 * Resumable uploads and quotas (CLOUD-19).
 *
 *   POST   /uploads                  start: { spaceId, parentId?, name, size, sha256?, contentType? }
 *   PUT    /uploads/:id/parts/:n     send part n (raw body; optional x-content-sha256)
 *   GET    /uploads/:id              which parts arrived → resume from `nextPart`
 *   POST   /uploads/:id/complete     assemble, verify and publish
 *   DELETE /uploads/:id              cancel
 */
export function uploadRoutes(db: Database, files: FilesService, uploads: UploadSessions) {
  return async (instance: FastifyInstance) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const tags = ['uploads'];
    const uid = (r: Parameters<typeof requireAuth>[0]) => requireAuth(r).user.id;
    const idParams = z.object({ id: z.uuid() });

    app.post(
      '/uploads',
      {
        ...user,
        schema: {
          tags,
          summary: 'Start a resumable upload',
          body: z.object({
            spaceId: z.uuid(),
            parentId: z.uuid().nullable().default(null),
            name: z.string().min(1).max(255),
            size: z.number().int().nonnegative(),
            sha256: z
              .string()
              .regex(/^[0-9a-fA-F]{64}$/)
              .optional(),
            contentType: z.string().max(255).optional(),
            onConflict: z.enum(['version', 'rename', 'fail']).default('version'),
            /** `media` uploads go straight into a Photos library (CLOUD-4). */
            target: z.enum(['files', 'media']).default('files'),
            /** The file's modified time where it came from, ms since the epoch (Files and Photos). */
            fileModifiedAt: z.number().int().positive().optional(),
          }),
          response: { 201: StatusSchema },
        },
      },
      async (request, reply) => {
        const b = request.body;
        const status = await uploads.create(uid(request), {
          spaceId: b.spaceId,
          parentId: b.parentId,
          name: b.name,
          size: b.size,
          onConflict: b.onConflict,
          target: b.target,
          ...(b.fileModifiedAt && { fileModifiedAt: new Date(b.fileModifiedAt) }),
          ...(b.sha256 && { sha256: b.sha256 }),
          ...(b.contentType && { contentType: b.contentType }),
        });
        return reply.code(201).send(statusDto(status));
      },
    );

    app.get(
      '/uploads',
      {
        ...user,
        schema: {
          tags,
          summary: 'Your unfinished uploads',
          response: {
            200: z.array(
              z.object({
                id: z.uuid(),
                spaceId: z.uuid(),
                parentId: z.uuid().nullable(),
                name: z.string(),
                size: z.number(),
                createdAt: z.iso.datetime(),
                expiresAt: z.iso.datetime(),
              }),
            ),
          },
        },
      },
      async (request) => (await uploads.listActive(uid(request))).map(sessionDto),
    );

    app.get(
      '/uploads/:id',
      { ...user, schema: { tags, params: idParams, response: { 200: StatusSchema } } },
      async (request) => statusDto(await uploads.status(uid(request), request.params.id)),
    );

    app.post(
      '/uploads/:id/complete',
      {
        ...user,
        schema: {
          tags,
          params: idParams,
          response: {
            200: z.union([
              z.object({ nodeId: z.uuid(), name: z.string(), created: z.boolean() }),
              z.object({ assetId: z.uuid(), status: z.enum(['added', 'duplicate', 'sidecar']) }),
            ]),
          },
        },
      },
      async (request) => {
        const result = await uploads.complete(uid(request), request.params.id);
        return result.target === 'media'
          ? { assetId: result.assetId, status: result.status }
          : { nodeId: result.node.id, name: result.node.name, created: result.created };
      },
    );

    app.delete(
      '/uploads/:id',
      { ...user, schema: { tags, params: idParams } },
      async (request, reply) => {
        await uploads.cancel(uid(request), request.params.id);
        return reply.code(204).send();
      },
    );

    app.get(
      '/spaces/:id/usage',
      { ...user, schema: { tags: ['spaces'], params: idParams, response: { 200: UsageSchema } } },
      (request) => files.usage(uid(request), request.params.id),
    );

    app.put(
      '/admin/spaces/:id/quota',
      {
        config: { auth: 'admin' },
        schema: {
          tags: ['admin'],
          summary: 'Set a space’s storage quota (null = installation default)',
          params: idParams,
          body: z.object({ quotaBytes: z.number().int().positive().nullable() }),
        },
      },
      async (request, reply) => {
        await withPrincipal(db, uid(request), (tx) =>
          elevated(tx, async () => {
            const updated = await tx
              .update(schema.spaces)
              .set({ quotaBytes: request.body.quotaBytes })
              .where(eq(schema.spaces.id, request.params.id))
              .returning({ id: schema.spaces.id });
            if (!updated.length) throw badRequest('No such space');
          }),
        );
        return reply.code(204).send();
      },
    );

    // Parts are raw bytes, so this route gets a scope without body parsers.
    await app.register((scope: FastifyInstance) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', (_request, _payload, done) => done(null));
      scope.withTypeProvider<ZodTypeProvider>().put(
        '/uploads/:id/parts/:part',
        {
          ...user,
          bodyLimit: Number.MAX_SAFE_INTEGER,
          schema: {
            tags,
            summary: 'Send one part (retry freely; re-sending replaces it)',
            params: z.object({ id: z.uuid(), part: z.coerce.number().int().min(1).max(10_000) }),
            headers: z
              .object({
                'content-length': z.coerce.number().int().nonnegative(),
                'x-content-sha256': z
                  .string()
                  .regex(/^[0-9a-fA-F]{64}$/)
                  .optional(),
              })
              .loose(),
            response: { 200: StatusSchema },
          },
        },
        async (request) => {
          const status = await uploads.putPart(
            uid(request),
            request.params.id,
            request.params.part,
            request.raw,
            {
              size: request.headers['content-length'],
              ...(request.headers['x-content-sha256'] && {
                sha256: request.headers['x-content-sha256'],
              }),
            },
          );
          return statusDto(status);
        },
      );
    });
  };
}
