import { ACTIVITY_ACTIONS } from '@keepbox/db';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { ACTIVITY_KINDS, type ActivityService } from './service.ts';

const Kind = z.enum(['all', ...(Object.keys(ACTIVITY_KINDS) as (keyof typeof ACTIVITY_KINDS)[])]);
const Query = z.object({
  who: z.enum(['all', 'me', 'others']).default('all'),
  kind: Kind.default('all'),
  before: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Include what happened to pages (CLOUD-65): items of kind `page`. Off for older clients. */
  pages: z.stringbool().default(false),
});
const Page = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      at: z.iso.datetime(),
      action: z.enum(ACTIVITY_ACTIONS),
      actor: z.union([
        z.object({ kind: z.literal('user'), id: z.uuid(), name: z.string(), you: z.boolean() }),
        z.object({ kind: z.enum(['link', 'system']) }),
      ]),
      item: z.object({
        id: z.uuid(),
        kind: z.enum(['folder', 'file', 'page']),
        name: z.string(),
        available: z.boolean(),
      }),
      parent: z.object({ id: z.uuid(), name: z.string() }).nullable(),
      data: z.record(z.string(), z.unknown()),
      count: z.number(),
    }),
  ),
  nextCursor: z.string().nullable(),
});

/** The activity feed (CLOUD-49). */
export function activityRoutes(activity: ActivityService) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const tags = ['activity'];
    const uid = (r: Parameters<typeof requireAuth>[0]) => requireAuth(r).user.id;
    const options = (q: z.infer<typeof Query>) => ({
      who: q.who,
      kind: q.kind,
      limit: q.limit,
      pages: q.pages,
      ...(q.before && { before: q.before }),
    });

    app.get(
      '/activity',
      {
        ...user,
        schema: {
          tags,
          summary: 'What happened in your files and in what’s shared with you, newest first',
          querystring: Query,
          response: { 200: Page },
        },
      },
      (request) => activity.list(uid(request), options(request.query)),
    );

    app.get(
      '/activity/files/:id',
      {
        ...user,
        schema: {
          tags,
          summary: 'What happened to one file, or in a folder and everything inside it',
          params: z.object({ id: z.uuid() }),
          querystring: Query,
          response: { 200: Page },
        },
      },
      (request) =>
        activity.list(uid(request), { ...options(request.query), nodeId: request.params.id }),
    );
    done();
  };
}
