import { SCOPE_NAMES } from '@keepbox/contracts';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { createPersonalSpace } from '../authz/spaces.ts';
import type { AccessTokens } from './tokens.ts';

const Token = z.object({
  id: z.uuid(),
  name: z.string(),
  scopes: z.array(z.string()),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime().nullable(),
});
const Create = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: z
    .array(z.enum(SCOPE_NAMES as [string, ...string[]]))
    .min(1)
    .max(SCOPE_NAMES.length),
  /** Null: no expiry (service accounts only). */
  expiresInDays: z.number().int().min(1).max(366).nullable().default(90),
});
const Created = z.object({ token: z.string(), info: Token });

/** Access tokens and service accounts (CLOUD-52). */
export function tokenRoutes(tokens: AccessTokens) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const admin = { config: { auth: 'admin' as const } };
    const id = z.object({ id: z.uuid() });

    app.get(
      '/auth/tokens',
      {
        ...user,
        schema: {
          tags: ['auth'],
          summary: 'Your access tokens',
          response: { 200: z.array(Token) },
        },
      },
      (request) => tokens.list(requireAuth(request).user.id),
    );
    app.post(
      '/auth/tokens',
      {
        ...user,
        schema: {
          tags: ['auth'],
          summary: 'Create an access token (shown once). Needs a recent sign-in in the browser.',
          body: Create,
          response: { 201: Created },
        },
      },
      async (request, reply) => {
        const auth = requireAuth(request);
        const b = request.body;
        return reply.code(201).send(
          await tokens.create(auth, {
            userId: auth.user.id,
            name: b.name,
            scopes: b.scopes as never,
            expiresInDays: b.expiresInDays,
          }),
        );
      },
    );
    app.delete(
      '/auth/tokens/:id',
      { ...user, schema: { tags: ['auth'], summary: 'Revoke an access token', params: id } },
      async (request, reply) => {
        const auth = requireAuth(request);
        await tokens.revoke(auth, auth.user.id, request.params.id);
        return reply.code(204).send();
      },
    );

    // ---- service accounts (administrators) ----------------------------------------
    app.get(
      '/admin/service-accounts',
      {
        ...admin,
        schema: {
          tags: ['admin'],
          summary: 'Service accounts for automation',
          response: {
            200: z.array(
              z.object({
                id: z.uuid(),
                name: z.string(),
                email: z.string(),
                status: z.string(),
                tokens: z.array(Token),
              }),
            ),
          },
        },
      },
      async () =>
        Promise.all(
          (await tokens.serviceAccounts()).map(async (a) => ({
            id: a.id,
            name: a.name,
            email: a.email,
            status: a.status,
            tokens: await tokens.list(a.id),
          })),
        ),
    );
    app.post(
      '/admin/service-accounts',
      {
        ...admin,
        schema: {
          tags: ['admin'],
          summary:
            'Create a service account (no password; share things with it and give it tokens)',
          body: z.object({ name: z.string().trim().min(1).max(100) }),
          response: { 201: z.object({ id: z.uuid(), name: z.string(), email: z.string() }) },
        },
      },
      async (request, reply) =>
        reply
          .code(201)
          .send(
            await tokens.createServiceAccount(
              requireAuth(request),
              request.body.name,
              (tx, uid, name) => createPersonalSpace(tx, uid, name),
            ),
          ),
    );
    app.post(
      '/admin/service-accounts/:id/tokens',
      {
        ...admin,
        schema: {
          tags: ['admin'],
          summary: 'Create a token for a service account (shown once)',
          params: id,
          body: Create,
          response: { 201: Created },
        },
      },
      async (request, reply) => {
        const b = request.body;
        return reply.code(201).send(
          await tokens.create(requireAuth(request), {
            userId: request.params.id,
            name: b.name,
            scopes: b.scopes as never,
            expiresInDays: b.expiresInDays,
          }),
        );
      },
    );
    app.delete(
      '/admin/service-accounts/:id/tokens/:tokenId',
      {
        ...admin,
        schema: { tags: ['admin'], params: z.object({ id: z.uuid(), tokenId: z.uuid() }) },
      },
      async (request, reply) => {
        await tokens.revoke(requireAuth(request), request.params.id, request.params.tokenId);
        return reply.code(204).send();
      },
    );
    done();
  };
}
