import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { FileThumbnails } from '@keepbox/media';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { HttpError } from '../../http-error.ts';

// Thumbnails are made by FileThumbnails in @keepbox/media (the worker warms the same cache).
export { FileThumbnails, thumbnailKind } from '@keepbox/media';

/** GET /files/:id/thumbnail (CLOUD-59). */
export function thumbnailRoutes(thumbnails: FileThumbnails) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    app.get(
      '/files/:id/thumbnail',
      {
        config: { auth: 'user' },
        schema: {
          tags: ['files'],
          summary:
            'A small preview (WebP, at most 512 px) of a photo, video, PDF or document; 404 when there is none',
          description:
            'Pass the current version as `v` to let clients cache it for good (a new version is a new URL).',
          params: z.object({ id: z.uuid() }),
          querystring: z.object({ v: z.uuid().optional() }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const result = await thumbnails.get(user.id, request.params.id);
        if (!result) throw new HttpError(404, 'No preview for this file');
        const etag = `"${result.versionId}"`;
        void reply
          .header('content-type', 'image/webp')
          .header('etag', etag)
          .header(
            'cache-control',
            request.query.v === result.versionId
              ? 'private, max-age=31536000, immutable'
              : 'private, no-cache',
          );
        if (request.headers['if-none-match'] === etag) return reply.code(304).send();
        return reply.send(result.data);
      },
    );
    done();
  };
}
