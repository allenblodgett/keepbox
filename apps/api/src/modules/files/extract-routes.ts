import { ExtractError, type ArchiveExtractor, type ExtractJob } from '@keepbox/files';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { HttpError } from '../../http-error.ts';

const Job = z.object({
  id: z.uuid(),
  nodeId: z.uuid(),
  spaceId: z.uuid(),
  archiveName: z.string(),
  targetId: z.uuid().nullable(),
  status: z.enum(['queued', 'running', 'done', 'failed', 'cancelled']),
  totalEntries: z.number().nullable(),
  doneEntries: z.number(),
  totalBytes: z.number().nullable(),
  doneBytes: z.number(),
  skipped: z.number(),
  error: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
const dto = (j: ExtractJob) => ({
  id: j.id,
  nodeId: j.nodeId,
  spaceId: j.spaceId,
  archiveName: j.archiveName,
  targetId: j.targetId,
  status: j.status,
  totalEntries: j.totalEntries,
  doneEntries: j.doneEntries,
  totalBytes: j.totalBytes,
  doneBytes: j.doneBytes,
  skipped: j.skipped,
  error: j.error,
  createdAt: j.createdAt.toISOString(),
  updatedAt: j.updatedAt.toISOString(),
});
const wrap = async <T>(fn: () => Promise<T>) => {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ExtractError) throw new HttpError(err.statusCode, err.message);
    throw err;
  }
};

/** Extracting zip archives on the server (CLOUD-51). */
export function extractRoutes(extractor: ArchiveExtractor) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const tags = ['files'];
    const uid = (r: Parameters<typeof requireAuth>[0]) => requireAuth(r).user.id;

    app.post(
      '/files/:id/extract',
      {
        ...user,
        schema: {
          tags,
          summary: 'Extract a zip archive into a new folder beside it (a job; runs on the server)',
          params: z.object({ id: z.uuid() }),
          response: { 201: Job },
        },
      },
      async (request, reply) =>
        reply
          .code(201)
          .send(dto(await wrap(() => extractor.create(uid(request), request.params.id)))),
    );

    app.get(
      '/files/extract-jobs',
      {
        ...user,
        schema: {
          tags,
          summary: 'Your extractions: running, and finished in the last hour',
          response: { 200: z.array(Job) },
        },
      },
      async (request) => (await extractor.recent(uid(request))).map(dto),
    );

    app.get(
      '/files/extract-jobs/:id',
      { ...user, schema: { tags, params: z.object({ id: z.uuid() }), response: { 200: Job } } },
      async (request) => dto(await wrap(() => extractor.get(uid(request), request.params.id))),
    );

    app.post(
      '/files/extract-jobs/:id/cancel',
      {
        ...user,
        schema: {
          tags,
          summary: 'Stop an extraction (what’s extracted stays)',
          params: z.object({ id: z.uuid() }),
        },
      },
      async (request, reply) => {
        await wrap(() => extractor.cancel(uid(request), request.params.id));
        return reply.code(204).send();
      },
    );
    done();
  };
}
