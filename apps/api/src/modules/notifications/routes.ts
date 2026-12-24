import { EMAIL_FREQUENCIES, NOTIFICATION_TYPES } from '@keepbox/db';
import type { NotificationsService } from '@keepbox/notifications';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { notFound } from '../../http-error.ts';

const Item = z.object({
  id: z.uuid(),
  type: z.enum(NOTIFICATION_TYPES),
  text: z.string(),
  excerpt: z.string().nullable(),
  link: z.string(),
  actor: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  count: z.number(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  read: z.boolean(),
});
const Prefs = z.object({
  emailFrequency: z.enum(EMAIL_FREQUENCIES),
  emailIncludeContent: z.boolean(),
  types: z.object(
    Object.fromEntries(
      NOTIFICATION_TYPES.map((t) => [t, z.object({ app: z.boolean(), email: z.boolean() })]),
    ) as Record<
      (typeof NOTIFICATION_TYPES)[number],
      z.ZodObject<{ app: z.ZodBoolean; email: z.ZodBoolean }>
    >,
  ),
});

/** Notifications (CLOUD-48): the bell, read state and preferences. */
export function notificationsRoutes(notifications: NotificationsService) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const tags = ['notifications'];
    const uid = (r: Parameters<typeof requireAuth>[0]) => requireAuth(r).user.id;

    app.get(
      '/notifications',
      {
        ...user,
        schema: {
          tags,
          summary: 'Your notifications, newest first, with the unread count',
          querystring: z.object({
            before: z.string().max(100).optional(),
            limit: z.coerce.number().int().min(1).max(100).default(30),
            unread: z.stringbool().default(false),
          }),
          response: {
            200: z.object({
              items: z.array(Item),
              unread: z.number(),
              nextCursor: z.string().nullable(),
            }),
          },
        },
      },
      (request) =>
        notifications.list(uid(request), {
          ...(request.query.before && { before: request.query.before }),
          limit: request.query.limit,
          unreadOnly: request.query.unread,
        }),
    );

    app.post(
      '/notifications/read',
      {
        ...user,
        schema: {
          tags,
          summary: 'Mark notifications read (all of them without `ids`)',
          body: z.object({ ids: z.array(z.uuid()).max(500).optional() }),
          response: { 200: z.object({ updated: z.number() }) },
        },
      },
      async (request) => ({
        updated: await notifications.markRead(uid(request), request.body.ids),
      }),
    );

    app.delete(
      '/notifications/:id',
      {
        ...user,
        schema: { tags, summary: 'Dismiss a notification', params: z.object({ id: z.uuid() }) },
      },
      async (request, reply) => {
        if (!(await notifications.dismiss(uid(request), request.params.id))) throw notFound();
        return reply.code(204).send();
      },
    );

    app.get(
      '/notifications/preferences',
      {
        ...user,
        schema: { tags, summary: 'Your notification settings', response: { 200: Prefs } },
      },
      (request) => notifications.preferences(uid(request)),
    );

    app.put(
      '/notifications/preferences',
      {
        ...user,
        schema: {
          tags,
          summary: 'Change your notification settings',
          body: Prefs,
          response: { 200: Prefs },
        },
      },
      (request) => notifications.setPreferences(uid(request), request.body),
    );
    done();
  };
}
