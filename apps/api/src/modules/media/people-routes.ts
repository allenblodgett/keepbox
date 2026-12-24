import type { People } from '@keepbox/media';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';

const PersonSchema = z
  .object({
    id: z.uuid(),
    name: z.string().nullable(),
    hidden: z.boolean(),
    faceCount: z.number(),
    photoCount: z.number(),
    coverFaceId: z.uuid().nullable(),
  })
  .meta({ id: 'MediaPerson' });

const FaceSchema = z
  .object({
    id: z.uuid(),
    box: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }),
    personId: z.uuid().nullable(),
    personName: z.string().nullable(),
    locked: z.boolean(),
  })
  .meta({ id: 'MediaFace' });

const SuggestedPerson = z.object({
  id: z.uuid(),
  name: z.string(),
  coverFaceId: z.uuid().nullable(),
});
const SuggestionSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('face'),
      faceId: z.uuid(),
      assetId: z.uuid(),
      person: SuggestedPerson,
      score: z.number(),
    }),
    z.object({
      kind: z.literal('person'),
      fromPersonId: z.uuid(),
      fromCoverFaceId: z.uuid().nullable(),
      fromFaceCount: z.number(),
      person: SuggestedPerson,
      score: z.number(),
    }),
  ])
  .meta({ id: 'MediaFaceSuggestion' });

const Name = z.string().trim().min(1).max(100);

/** People in Photos (CLOUD-44): `/api/v1/media/people/…`, `/media/faces/…`. */
export function peopleRoutes(people: People) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const admin = { config: { auth: 'admin' as const } };
    const tags = ['media'];
    const uid = (r: FastifyRequest) => requireAuth(r).user.id;
    const idParam = z.object({ id: z.uuid() });
    const spaceQuery = z.object({ spaceId: z.uuid() });

    // ---- switches -----------------------------------------------------------------
    app.get(
      '/admin/faces',
      {
        ...admin,
        schema: { tags: ['admin'], response: { 200: z.object({ enabled: z.boolean() }) } },
      },
      () => people.instanceSettings(),
    );
    app.put(
      '/admin/faces',
      {
        ...admin,
        schema: {
          tags: ['admin'],
          summary: 'Allow face recognition on this installation (off forgets every face)',
          body: z.object({ enabled: z.boolean() }),
        },
      },
      async (request, reply) => {
        await people.setInstanceEnabled(uid(request), request.body.enabled);
        return reply.code(204).send();
      },
    );

    app.get(
      '/media/faces/settings',
      {
        ...user,
        schema: {
          tags,
          querystring: spaceQuery,
          response: {
            200: z.object({
              allowed: z.boolean(),
              enabled: z.boolean(),
              canChange: z.boolean(),
              canEdit: z.boolean(),
              scanned: z.number(),
              total: z.number(),
            }),
          },
        },
      },
      (request) => people.settings(uid(request), request.query.spaceId),
    );
    app.put(
      '/media/faces/settings',
      {
        ...user,
        schema: {
          tags,
          summary: 'Turn face recognition on or off for a library (owners; off forgets its faces)',
          body: z.object({ spaceId: z.uuid(), enabled: z.boolean() }),
        },
      },
      async (request, reply) => {
        await people.setEnabled(uid(request), request.body.spaceId, request.body.enabled);
        return reply.code(204).send();
      },
    );

    // ---- people -------------------------------------------------------------------
    app.get(
      '/media/people',
      {
        ...user,
        schema: {
          tags,
          querystring: spaceQuery.extend({ hidden: z.stringbool().optional() }),
          response: { 200: z.array(PersonSchema) },
        },
      },
      (request) =>
        people.list(uid(request), request.query.spaceId, { hidden: request.query.hidden ?? false }),
    );
    app.get(
      '/media/people/:id',
      {
        ...user,
        schema: {
          tags,
          params: idParam,
          response: {
            200: PersonSchema.extend({ spaceId: z.uuid(), canEdit: z.boolean() }),
          },
        },
      },
      async (request) => {
        const p = await people.get(uid(request), request.params.id);
        return {
          id: p.person.id,
          spaceId: p.person.spaceId,
          name: p.person.name,
          hidden: p.person.hidden,
          faceCount: p.faceCount,
          photoCount: p.photoCount,
          coverFaceId: p.coverFaceId,
          canEdit: p.canEdit,
        };
      },
    );
    app.patch(
      '/media/people/:id',
      {
        ...user,
        schema: {
          tags,
          summary: 'Rename, hide or set the cover. A name already in use merges the two.',
          params: idParam,
          body: z.object({
            name: Name.nullable().optional(),
            hidden: z.boolean().optional(),
            coverFaceId: z.uuid().nullable().optional(),
          }),
          response: { 200: z.object({ id: z.uuid(), merged: z.boolean() }) },
        },
      },
      (request) => people.update(uid(request), request.params.id, request.body),
    );
    app.post(
      '/media/people/:id/merge',
      {
        ...user,
        schema: {
          tags,
          summary: 'Merge other people into this one',
          params: idParam,
          body: z.object({ ids: z.array(z.uuid()).min(1).max(100) }),
        },
      },
      async (request, reply) => {
        await people.merge(uid(request), request.params.id, request.body.ids);
        return reply.code(204).send();
      },
    );
    app.get(
      '/media/people/:id/faces',
      {
        ...user,
        schema: {
          tags,
          params: idParam,
          response: {
            200: z.array(z.object({ id: z.uuid(), assetId: z.uuid(), locked: z.boolean() })),
          },
        },
      },
      (request) => people.facesOfPerson(uid(request), request.params.id),
    );

    // ---- faces --------------------------------------------------------------------
    app.get(
      '/media/assets/:id/faces',
      { ...user, schema: { tags, params: idParam, response: { 200: z.array(FaceSchema) } } },
      (request) => people.facesOf(uid(request), request.params.id),
    );
    app.put(
      '/media/faces/:id/person',
      {
        ...user,
        schema: {
          tags,
          summary: 'Say who this face is (an existing person or a name)',
          params: idParam,
          body: z.union([z.object({ personId: z.uuid() }), z.object({ name: Name })]),
          response: { 200: z.object({ personId: z.uuid() }) },
        },
      },
      (request) => people.assignFace(uid(request), request.params.id, request.body),
    );
    app.post(
      '/media/faces/:id/not',
      {
        ...user,
        schema: {
          tags,
          summary: '"Not this person": never group this face with them again',
          params: idParam,
          body: z.object({ personId: z.uuid() }),
        },
      },
      async (request, reply) => {
        await people.rejectFace(uid(request), request.params.id, request.body.personId);
        return reply.code(204).send();
      },
    );
    app.get(
      '/media/faces/:id/crop',
      {
        ...user,
        schema: {
          tags,
          summary: 'The face, cropped (WebP)',
          params: idParam,
          querystring: z.object({ size: z.coerce.number().int().min(48).max(512).optional() }),
        },
      },
      async (request, reply) => {
        const { body, etag } = await people.faceCrop(
          uid(request),
          request.params.id,
          request.query.size ?? 160,
        );
        const tag = `"${etag}"`;
        reply.header('etag', tag).header('cache-control', 'private, max-age=3600');
        if (request.headers['if-none-match'] === tag) return reply.code(304).send();
        return reply.type('image/webp').send(body);
      },
    );

    // ---- "Is this …?" -------------------------------------------------------------
    app.get(
      '/media/faces/suggestions',
      {
        ...user,
        schema: { tags, querystring: spaceQuery, response: { 200: z.array(SuggestionSchema) } },
      },
      (request) => people.suggestions(uid(request), request.query.spaceId),
    );
    app.post(
      '/media/faces/suggestions/answer',
      {
        ...user,
        schema: {
          tags,
          summary: 'Yes puts them together (confirmed); no is remembered',
          body: z.discriminatedUnion('kind', [
            z.object({
              kind: z.literal('face'),
              faceId: z.uuid(),
              personId: z.uuid(),
              same: z.boolean(),
            }),
            z.object({
              kind: z.literal('person'),
              fromPersonId: z.uuid(),
              personId: z.uuid(),
              same: z.boolean(),
            }),
          ]),
        },
      },
      async (request, reply) => {
        await people.answer(uid(request), request.body);
        return reply.code(204).send();
      },
    );

    done();
  };
}
