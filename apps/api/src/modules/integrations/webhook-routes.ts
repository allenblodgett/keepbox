import {
  WEBHOOK_EVENTS,
  WEBHOOK_EVENT_TYPES,
  WebhookError,
  type DeliveryRow,
  type WebhookRow,
  type WebhookService,
} from '@keepbox/webhooks';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { HttpError } from '../../http-error.ts';

const Event = z.enum(WEBHOOK_EVENT_TYPES as [string, ...string[]]);
const Body = z.object({
  name: z.string().trim().min(1).max(100),
  url: z.string().trim().min(1).max(2000),
  /** Empty: every event. */
  events: z.array(Event).max(WEBHOOK_EVENT_TYPES.length).default([]),
  folderId: z.uuid().nullable().default(null),
  enabled: z.boolean().default(true),
  /** Administrators only: let it reach private networks. */
  allowPrivate: z.boolean().default(false),
});
const Webhook = z.object({
  id: z.uuid(),
  name: z.string(),
  url: z.string(),
  events: z.array(z.string()),
  folderId: z.uuid().nullable(),
  enabled: z.boolean(),
  allowPrivate: z.boolean(),
  disabledReason: z.string().nullable(),
  consecutiveFailures: z.number(),
  lastDeliveryAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
const Delivery = z.object({
  id: z.uuid(),
  eventType: z.string(),
  status: z.enum(['pending', 'delivered', 'failed']),
  attempts: z.number(),
  lastStatus: z.number().nullable(),
  lastError: z.string().nullable(),
  durationMs: z.number().nullable(),
  createdAt: z.iso.datetime(),
  lastAttemptAt: z.iso.datetime().nullable(),
  nextAttemptAt: z.iso.datetime(),
  payload: z.record(z.string(), z.unknown()),
});
const dto = (w: WebhookRow) => ({
  id: w.id,
  name: w.name,
  url: w.url,
  events: w.events,
  folderId: w.folderId,
  enabled: w.enabled,
  allowPrivate: w.allowPrivate,
  disabledReason: w.disabledReason,
  consecutiveFailures: w.consecutiveFailures,
  lastDeliveryAt: w.lastDeliveryAt?.toISOString() ?? null,
  createdAt: w.createdAt.toISOString(),
});
const deliveryDto = (d: DeliveryRow) => ({
  id: d.id,
  eventType: d.eventType,
  status: d.status,
  attempts: d.attempts,
  lastStatus: d.lastStatus,
  lastError: d.lastError,
  durationMs: d.durationMs,
  createdAt: d.createdAt.toISOString(),
  lastAttemptAt: d.lastAttemptAt?.toISOString() ?? null,
  nextAttemptAt: d.nextAttemptAt.toISOString(),
  payload: d.payload,
});
const wrap = async <T>(fn: () => Promise<T>) => {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof WebhookError) throw new HttpError(err.statusCode, err.message);
    throw err;
  }
};

/** Webhooks (CLOUD-53). */
export function webhookRoutes(webhooks: WebhookService) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const tags = ['webhooks'];
    const id = z.object({ id: z.uuid() });
    const me = (r: Parameters<typeof requireAuth>[0]) => {
      const { user: u } = requireAuth(r);
      return { id: u.id, isAdmin: u.isAdmin };
    };

    app.get(
      '/webhooks/events',
      {
        ...user,
        schema: {
          tags,
          summary: 'The event catalog (version 1): what webhooks can subscribe to',
          response: { 200: z.array(z.object({ type: z.string(), description: z.string() })) },
        },
      },
      () => Object.entries(WEBHOOK_EVENTS).map(([type, description]) => ({ type, description })),
    );

    app.get(
      '/webhooks',
      { ...user, schema: { tags, summary: 'Your webhooks', response: { 200: z.array(Webhook) } } },
      async (request) => (await webhooks.list(me(request).id)).map(dto),
    );

    app.post(
      '/webhooks',
      {
        ...user,
        schema: {
          tags,
          summary: 'Create a webhook; its signing secret (whsec_…) is returned this once',
          body: Body,
          response: { 201: z.object({ webhook: Webhook, secret: z.string() }) },
        },
      },
      async (request, reply) => {
        const { webhook, secret } = await wrap(() =>
          webhooks.create(me(request), request.body as never),
        );
        return reply.code(201).send({ webhook: dto(webhook), secret });
      },
    );

    app.put(
      '/webhooks/:id',
      { ...user, schema: { tags, params: id, body: Body, response: { 200: Webhook } } },
      async (request) =>
        dto(
          await wrap(() => webhooks.update(me(request), request.params.id, request.body as never)),
        ),
    );

    app.delete(
      '/webhooks/:id',
      { ...user, schema: { tags, params: id } },
      async (request, reply) => {
        await wrap(() => webhooks.remove(me(request).id, request.params.id));
        return reply.code(204).send();
      },
    );

    app.post(
      '/webhooks/:id/secret',
      {
        ...user,
        schema: {
          tags,
          summary: 'Replace the signing secret (returned this once)',
          params: id,
          response: { 200: z.object({ secret: z.string() }) },
        },
      },
      async (request) => ({
        secret: await wrap(() => webhooks.rotateSecret(me(request).id, request.params.id)),
      }),
    );

    app.post(
      '/webhooks/:id/ping',
      { ...user, schema: { tags, summary: 'Send a test event', params: id } },
      async (request, reply) => {
        await wrap(() => webhooks.ping(me(request).id, request.params.id));
        return reply.code(202).send();
      },
    );

    app.get(
      '/webhooks/:id/deliveries',
      {
        ...user,
        schema: {
          tags,
          summary: 'Recent deliveries (30 days)',
          params: id,
          response: { 200: z.array(Delivery) },
        },
      },
      async (request) =>
        (await webhooks.deliveries(me(request).id, request.params.id)).map(deliveryDto),
    );

    app.post(
      '/webhooks/:id/deliveries/:deliveryId/redeliver',
      { ...user, schema: { tags, params: z.object({ id: z.uuid(), deliveryId: z.uuid() }) } },
      async (request, reply) => {
        await wrap(() =>
          webhooks.redeliver(me(request).id, request.params.id, request.params.deliveryId),
        );
        return reply.code(202).send();
      },
    );
    done();
  };
}
