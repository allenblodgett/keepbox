import { AVAILABILITIES } from '@keepbox/db';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { notFound } from '../../http-error.ts';
import type { RealtimeHub } from '../realtime/hub.ts';
import type { PresenceService } from './service.ts';

const Shown = z.enum(['online', 'away', 'dnd', 'offline']);
const Person = z.object({
  id: z.uuid(),
  name: z.string(),
  shown: Shown,
  message: z.string().nullable(),
});
const Mine = z.object({
  availability: z.enum(AVAILABILITIES),
  message: z.string().nullable(),
  clearAt: z.iso.datetime().nullable(),
  shown: Shown,
});

/** Presence and personal status (CLOUD-50). */
export function presenceRoutes(hub: RealtimeHub, presence: PresenceService) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const tags = ['presence'];

    app.put(
      '/realtime/:connectionId/presence',
      {
        ...user,
        schema: {
          tags,
          summary:
            'Say which view this tab shows (one of its topics, or null) and whether you’re idle',
          params: z.object({ connectionId: z.uuid() }),
          body: z.object({
            topic: z.string().max(200).nullable(),
            idle: z.boolean().default(false),
          }),
        },
      },
      async (request, reply) => {
        const { session } = requireAuth(request);
        const ok = await hub.setPresence(
          request.params.connectionId,
          session.id,
          request.body.topic,
          request.body.idle,
        );
        if (!ok) throw notFound('That connection is closed, or doesn’t follow that view');
        return reply.code(204).send();
      },
    );

    app.get(
      '/presence',
      {
        ...user,
        schema: {
          tags,
          summary: 'Who else is on a view right now (a realtime topic you may follow)',
          querystring: z.object({ topic: z.string().max(200) }),
          response: { 200: z.array(Person) },
        },
      },
      async (request) => {
        const { user: me } = requireAuth(request);
        if (!(await hub.mayFollow(me.id, request.query.topic))) throw notFound();
        return presence.here(me.id, request.query.topic);
      },
    );

    app.get(
      '/status',
      { ...user, schema: { tags, summary: 'Your status', response: { 200: Mine } } },
      (request) => presence.mine(requireAuth(request).user.id),
    );

    app.put(
      '/status',
      {
        ...user,
        schema: {
          tags,
          summary: 'Set your status and message',
          body: z.object({
            availability: z.enum(AVAILABILITIES),
            message: z.string().max(100).nullable().default(null),
            clearAt: z.iso.datetime().nullable().default(null),
          }),
          response: { 200: Mine },
        },
      },
      (request) =>
        presence.set(requireAuth(request).user.id, {
          availability: request.body.availability,
          message: request.body.message,
          clearAt: request.body.clearAt ? new Date(request.body.clearAt) : null,
        }),
    );

    app.get(
      '/status/people',
      {
        ...user,
        schema: {
          tags,
          summary: 'How people appear right now (online, away, do not disturb, offline)',
          querystring: z.object({
            ids: z
              .string()
              .transform((s) => s.split(',').filter(Boolean))
              .pipe(z.array(z.uuid()).max(100)),
          }),
          response: { 200: z.array(Person) },
        },
      },
      (request) => presence.of(request.query.ids),
    );
    done();
  };
}
