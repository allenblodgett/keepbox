import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { MAX_PAGE_BYTES, MAX_TITLE_LENGTH, type PagesService } from './service.ts';

const Doc = z.looseObject({ type: z.literal('doc'), content: z.array(z.unknown()).optional() });
const Summary = z.object({
  id: z.uuid(),
  parentId: z.uuid().nullable(),
  position: z.number().int(),
  title: z.string(),
  icon: z.string().nullable(),
  isHome: z.boolean(),
  updatedAt: z.iso.datetime(),
});
const Tree = z.object({ pages: z.array(Summary), canEdit: z.boolean() });
const Page = Summary.extend({
  spaceId: z.uuid(),
  content: Doc,
  revision: z.number().int(),
  updatedBy: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  createdAt: z.iso.datetime(),
  trashedAt: z.iso.datetime().nullable(),
  canEdit: z.boolean(),
  canComment: z.boolean(),
});
const Version = z.object({
  id: z.uuid(),
  revision: z.number().int(),
  title: z.string(),
  author: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
const Title = z.string().max(MAX_TITLE_LENGTH * 2);
const Icon = z.string().max(32).nullable();
const IdParams = z.object({ id: z.uuid() });
const SpaceQuery = z.object({ spaceId: z.uuid() });
/** Room for the largest page, plus JSON overhead. */
const bodyLimit = MAX_PAGE_BYTES * 2;

/** Pages: a wiki for each space (CLOUD-65, ADR-0045). */
export function pagesRoutes(pages: PagesService) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const tags = ['pages'];
    const uid = (r: Parameters<typeof requireAuth>[0]) => requireAuth(r).user.id;

    app.get(
      '/pages',
      {
        ...user,
        schema: {
          tags,
          summary: 'A space’s pages (not in the trash), for its page tree',
          querystring: SpaceQuery,
          response: { 200: Tree },
        },
      },
      (request) => pages.tree(uid(request), request.query.spaceId),
    );

    app.get(
      '/pages/home',
      {
        ...user,
        schema: {
          tags,
          summary: 'The page a space opens on, if it has one',
          querystring: SpaceQuery,
          response: { 200: z.object({ id: z.uuid().nullable() }) },
        },
      },
      async (request) => ({ id: await pages.home(uid(request), request.query.spaceId) }),
    );

    app.get(
      '/pages/trash',
      {
        ...user,
        schema: {
          tags,
          summary: 'Pages in a space’s trash (each with the subpages that went with it)',
          querystring: SpaceQuery,
          response: {
            200: z.array(
              z.object({
                id: z.uuid(),
                title: z.string(),
                icon: z.string().nullable(),
                trashedAt: z.iso.datetime(),
                subpages: z.number().int(),
              }),
            ),
          },
        },
      },
      (request) => pages.trashed(uid(request), request.query.spaceId),
    );

    app.get(
      '/pages/search',
      {
        ...user,
        schema: {
          tags,
          summary: 'Pages whose title or words match (in one space, or every space you can see)',
          querystring: z.object({
            q: z.string().min(1).max(200),
            spaceId: z.uuid().optional(),
            limit: z.coerce.number().int().min(1).max(100).optional(),
          }),
          response: {
            200: z.array(
              z.object({
                id: z.uuid(),
                spaceId: z.uuid(),
                title: z.string(),
                icon: z.string().nullable(),
                excerpt: z.string(),
              }),
            ),
          },
        },
      },
      (request) => {
        const { q, spaceId, limit } = request.query;
        return pages.search(uid(request), q, {
          ...(spaceId && { spaceId }),
          ...(limit && { limit }),
        });
      },
    );

    app.post(
      '/pages',
      {
        ...user,
        bodyLimit,
        schema: {
          tags,
          summary: 'A new page (needs editor access to the space)',
          body: z.object({
            spaceId: z.uuid(),
            parentId: z.uuid().nullable().optional(),
            title: Title.optional(),
            icon: Icon.optional(),
            content: z.unknown().optional(),
            home: z.boolean().optional(),
          }),
          response: { 201: Page },
        },
      },
      async (request, reply) => {
        const page = await pages.create(uid(request), request.body);
        return reply.code(201).send(page);
      },
    );

    app.get(
      '/pages/:id',
      { ...user, schema: { tags, summary: 'A page', params: IdParams, response: { 200: Page } } },
      (request) => pages.get(uid(request), request.params.id),
    );

    app.patch(
      '/pages/:id',
      {
        ...user,
        bodyLimit,
        schema: {
          tags,
          summary: 'Save a page',
          description:
            'A content save names `baseRevision`, the revision it was made from. If someone ' +
            'else saved since, it is refused with 409 and nothing is overwritten.',
          params: IdParams,
          body: z.object({
            baseRevision: z.number().int().optional(),
            title: Title.optional(),
            icon: Icon.optional(),
            content: z.unknown().optional(),
          }),
          response: { 200: Page },
        },
      },
      (request) => pages.update(uid(request), request.params.id, request.body),
    );

    app.post(
      '/pages/:id/move',
      {
        ...user,
        schema: {
          tags,
          summary: 'Move a page under another (or to the top), at a position among its siblings',
          params: IdParams,
          body: z.object({
            parentId: z.uuid().nullable(),
            index: z.number().int().min(0),
          }),
          response: { 200: Tree },
        },
      },
      (request) => pages.move(uid(request), request.params.id, request.body),
    );

    app.put(
      '/pages/:id/home',
      {
        ...user,
        schema: {
          tags,
          summary: 'Make this the page its space opens on (or not)',
          params: IdParams,
          body: z.object({ home: z.boolean() }),
          response: { 200: Page },
        },
      },
      (request) => pages.setHome(uid(request), request.params.id, request.body.home),
    );

    app.post(
      '/pages/:id/trash',
      {
        ...user,
        schema: { tags, summary: 'Put a page (and its subpages) in the trash', params: IdParams },
      },
      async (request, reply) => {
        await pages.trash(uid(request), request.params.id);
        return reply.code(204).send();
      },
    );

    app.post(
      '/pages/:id/restore',
      {
        ...user,
        schema: {
          tags,
          summary: 'Bring a page (and its subpages) back from the trash',
          params: IdParams,
          response: { 200: Page },
        },
      },
      (request) => pages.restore(uid(request), request.params.id),
    );

    app.delete(
      '/pages/:id',
      {
        ...user,
        schema: { tags, summary: 'Delete a page in the trash for good', params: IdParams },
      },
      async (request, reply) => {
        await pages.deleteForever(uid(request), request.params.id);
        return reply.code(204).send();
      },
    );

    app.get(
      '/pages/:id/versions',
      {
        ...user,
        schema: {
          tags,
          summary: 'A page’s earlier versions, newest first',
          params: IdParams,
          response: { 200: z.array(Version) },
        },
      },
      (request) => pages.versions(uid(request), request.params.id),
    );

    app.get(
      '/pages/:id/versions/:versionId',
      {
        ...user,
        schema: {
          tags,
          summary: 'One earlier version of a page',
          params: z.object({ id: z.uuid(), versionId: z.uuid() }),
          response: { 200: z.object({ title: z.string(), content: Doc }) },
        },
      },
      (request) => pages.version(uid(request), request.params.id, request.params.versionId),
    );

    app.post(
      '/pages/:id/versions/:versionId/restore',
      {
        ...user,
        schema: {
          tags,
          summary: 'Make an earlier version current again (saved as a new version)',
          params: z.object({ id: z.uuid(), versionId: z.uuid() }),
          response: { 200: Page },
        },
      },
      (request) => pages.restoreVersion(uid(request), request.params.id, request.params.versionId),
    );

    done();
  };
}
