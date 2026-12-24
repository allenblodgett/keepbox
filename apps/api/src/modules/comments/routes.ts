import { COMMENTABLE_TYPES } from '@keepbox/db';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { MAX_COMMENT_LENGTH, type CommentsService } from './service.ts';

const Target = z.object({ type: z.enum(COMMENTABLE_TYPES), id: z.uuid() });
const People = z.record(z.string(), z.string());
const CommentSchema = z.object({
  id: z.uuid(),
  author: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  body: z.string(),
  createdAt: z.iso.datetime(),
  editedAt: z.iso.datetime().nullable(),
  canEdit: z.boolean(),
  canDelete: z.boolean(),
});
const Posted = z.object({ comment: CommentSchema, people: People });
const Body = z.object({ body: z.string().max(MAX_COMMENT_LENGTH * 2) });

/** Comments and @mentions (CLOUD-47). */
export function commentsRoutes(comments: CommentsService) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const tags = ['comments'];
    const uid = (r: Parameters<typeof requireAuth>[0]) => requireAuth(r).user.id;

    app.get(
      '/comments/:type/:id',
      {
        ...user,
        schema: {
          tags,
          summary: 'The comments on a file, folder, photo or album, oldest first',
          description: 'A mention is written `@{user id}` in `body`; `people` has their names.',
          params: Target,
          response: {
            200: z.object({
              comments: z.array(CommentSchema),
              people: People,
              canComment: z.boolean(),
              readAt: z.iso.datetime().nullable(),
            }),
          },
        },
      },
      (request) => comments.thread(uid(request), request.params),
    );

    app.post(
      '/comments/:type/:id',
      {
        ...user,
        schema: {
          tags,
          summary: 'Comment (needs commenter access); mention people with `@{user id}`',
          params: Target,
          body: Body,
          response: { 201: Posted },
        },
      },
      async (request, reply) =>
        reply
          .code(201)
          .send(await comments.create(uid(request), request.params, request.body.body)),
    );

    app.post(
      '/comments/:type/:id/read',
      {
        ...user,
        schema: { tags, summary: 'Mark the comments on an item as read', params: Target },
      },
      async (request, reply) => {
        await comments.markRead(uid(request), request.params);
        return reply.code(204).send();
      },
    );

    app.get(
      '/comments/:type/:id/mentionable',
      {
        ...user,
        schema: {
          tags,
          summary: 'People who can see the item, for @mention suggestions',
          params: Target,
          querystring: z.object({ q: z.string().trim().max(100).default('') }),
          response: {
            200: z.array(z.object({ id: z.uuid(), displayName: z.string(), email: z.string() })),
          },
        },
      },
      (request) => comments.mentionable(uid(request), request.params, request.query.q),
    );

    app.post(
      '/comments/counts',
      {
        ...user,
        schema: {
          tags,
          summary: 'Comment counts (total and unread) for a batch of items',
          body: z.object({
            type: z.enum(COMMENTABLE_TYPES),
            ids: z.array(z.uuid()).max(1000),
          }),
          response: {
            200: z.record(z.string(), z.object({ total: z.number(), unread: z.number() })),
          },
        },
      },
      (request) => comments.counts(uid(request), request.body.type, request.body.ids),
    );

    app.patch(
      '/comments/:commentId',
      {
        ...user,
        schema: {
          tags,
          summary: 'Edit your comment',
          params: z.object({ commentId: z.uuid() }),
          body: Body,
          response: { 200: Posted },
        },
      },
      (request) => comments.update(uid(request), request.params.commentId, request.body.body),
    );

    app.delete(
      '/comments/:commentId',
      {
        ...user,
        schema: {
          tags,
          summary: 'Delete a comment (yours, or any on something you own)',
          params: z.object({ commentId: z.uuid() }),
        },
      },
      async (request, reply) => {
        await comments.remove(uid(request), request.params.commentId);
        return reply.code(204).send();
      },
    );
    done();
  };
}
