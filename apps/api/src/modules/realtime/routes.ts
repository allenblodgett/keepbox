import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { HttpError, notFound } from '../../http-error.ts';
import { MAX_TOPICS, type RealtimeHub } from './hub.ts';

/**
 * The realtime channel (CLOUD-46, ADR-0026): one Server-Sent Events stream per
 * tab, and an ordinary request to choose what it follows.
 */
export function realtimeRoutes(hub: RealtimeHub) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const tags = ['realtime'];

    app.get(
      '/realtime',
      {
        config: { auth: 'user' },
        schema: {
          tags,
          summary: 'Event stream (text/event-stream) of changes to the views this tab follows',
          description:
            'Events: `hello` {connectionId}, `change` {topics}, `revoked` {topics}, `resync`, ' +
            '`bye` {reason}. Choose topics with PUT /realtime/{connectionId}/topics.',
        },
      },
      (request, reply) => {
        const { user, session } = requireAuth(request);
        if (!hub.hasRoom(user.id)) throw new HttpError(429, 'Too many open tabs for this account');
        reply.hijack();
        const raw = reply.raw;
        raw.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          // Reverse proxies (nginx) must not buffer the stream.
          'x-accel-buffering': 'no',
        });
        const id = hub.connect(user.id, session.id, {
          write: (chunk) => void raw.write(chunk),
          end: () => void raw.end(),
        });
        raw.on('close', () => {
          if (id) hub.disconnect(id);
        });
      },
    );

    app.put(
      '/realtime/:connectionId/topics',
      {
        config: { auth: 'user' },
        schema: {
          tags,
          summary: 'Choose what this tab follows (replaces the previous choice)',
          params: z.object({ connectionId: z.uuid() }),
          body: z.object({ topics: z.array(z.string().max(200)).max(MAX_TOPICS) }),
          response: {
            200: z.object({ accepted: z.array(z.string()), denied: z.array(z.string()) }),
          },
        },
      },
      async (request) => {
        const { session } = requireAuth(request);
        const result = await hub.subscribe(
          request.params.connectionId,
          session.id,
          request.body.topics,
        );
        if (!result) throw notFound('That connection is closed');
        return result;
      },
    );
    done();
  };
}
