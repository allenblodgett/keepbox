import type { InstanceInfo } from '@keepbox/db';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requestMeta, requireAuth } from '../../auth.ts';
import { forbidden } from '../../http-error.ts';
import type { ClientLoginService } from './client-login.ts';

/** Apps signing in through the browser (CLOUD-39, ADR-0033). */
export function clientLoginRoutes(
  logins: ClientLoginService,
  getInstance: () => Promise<InstanceInfo>,
) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const tags = ['auth'];
    const flow = z.object({ id: z.uuid() });

    app.post(
      '/auth/client-login',
      {
        config: { auth: 'public', rateLimit: { max: 10, timeWindow: '1 minute' } },
        schema: {
          tags,
          summary: 'Start signing an app in: open loginUrl in a browser, show code, then poll',
          body: z.object({
            clientName: z.string().trim().min(1).max(100),
            /** Where the browser goes after the person answers: the app's own URL scheme. */
            returnUrl: z.string().max(300).optional(),
          }),
          response: {
            201: z.object({
              loginUrl: z.url(),
              code: z.string(),
              pollToken: z.string(),
              pollUrl: z.url(),
              expiresAt: z.iso.datetime(),
            }),
          },
        },
      },
      async (request, reply) =>
        reply
          .code(201)
          .send(
            await logins.start(
              request.body.clientName,
              requestMeta(request),
              request.body.returnUrl ?? null,
            ),
          ),
    );

    app.post(
      '/auth/client-login/poll',
      {
        config: { auth: 'public', rateLimit: { max: 120, timeWindow: '1 minute' } },
        schema: {
          tags,
          summary: 'Ask whether the person approved the app; the token is returned once',
          description: '202 while waiting; 200 with the token; 410 when denied or expired.',
          body: z.object({ pollToken: z.string().min(20).max(200) }),
        },
      },
      async (request, reply) => {
        const result = await logins.poll(request.body.pollToken);
        if (result.status === 'pending') return reply.code(202).send({ status: 'pending' });
        if (result.status !== 'approved') return reply.code(410).send({ status: result.status });
        const server = await getInstance();
        return reply.code(200).send({
          status: 'approved',
          token: result.token,
          userId: result.userId,
          // Apps keep accounts apart by installation (and check it never changes for a URL).
          instanceId: server.instanceId,
          instanceName: server.name,
        });
      },
    );

    app.get(
      '/auth/client-login/:id',
      {
        config: { auth: 'user' },
        schema: {
          tags,
          summary: 'What app is asking to sign in (for the approval page)',
          params: flow,
          response: {
            200: z.object({
              clientName: z.string(),
              code: z.string(),
              ip: z.string().nullable(),
              expiresAt: z.iso.datetime(),
              /** Send the browser back to the app here after answering. */
              returnUrl: z.string().nullable(),
            }),
          },
        },
      },
      (request) => logins.describe(request.params.id),
    );

    for (const [path, approve] of [
      ['approve', true],
      ['deny', false],
    ] as const) {
      app.post(
        `/auth/client-login/:id/${path}`,
        {
          config: { auth: 'user' },
          schema: {
            tags,
            summary: approve ? 'Let the app sign in' : 'Refuse the app',
            params: flow,
          },
        },
        async (request, reply) => {
          const { user, session } = requireAuth(request);
          // Answered in the person's browser, not by another app or token.
          if (session.kind !== 'browser')
            throw forbidden('Approve apps from Keepbox in your browser');
          await logins.decide(request.params.id, user, approve, {
            ...requestMeta(request),
            aal: session.aal,
            authenticatedAt: session.authenticatedAt,
          });
          return reply.code(204).send();
        },
      );
    }
    done();
  };
}
