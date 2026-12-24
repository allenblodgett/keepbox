import { MAIL_PROVIDERS, schema, withSystem, type Database } from '@keepbox/db';
import { openSecret, sealSecret } from '@keepbox/storage';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requestMeta, requireAuth } from '../../auth.ts';
import { badRequest } from '../../http-error.ts';
import { deliver, MAIL_SECRET_PURPOSE, messages, type MailConfig, type Mailer } from '@keepbox/mail';

const Host = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9.-]+$|^\[[0-9a-fA-F:.]+\]$/, 'Enter a host name or IP address');

/** What an admin enters. The secret is write-only: omit it to keep the saved one. */
const SettingsBody = z.object({
  provider: z.enum(MAIL_PROVIDERS),
  fromName: z.string().trim().min(1).max(100),
  fromAddress: z.email().max(320),
  smtp: z
    .object({
      host: Host,
      port: z.number().int().min(1).max(65535),
      security: z.enum(['tls', 'starttls', 'none']),
      username: z.string().trim().max(256).nullable().optional(),
    })
    .optional(),
  mailgun: z.object({ domain: Host, region: z.enum(['us', 'eu']) }).optional(),
  /** Microsoft 365 through Graph: the Entra ID app (the secret is its client secret). */
  microsoft365: z
    .object({
      tenantId: z
        .string()
        .trim()
        .regex(
          /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9.-]+\.[a-z]{2,})$/i,
          'Enter the tenant ID (a GUID) or its domain',
        ),
      clientId: z.guid('Enter the application (client) ID'),
    })
    .optional(),
  secret: z.string().min(1).max(2048).optional(),
});
type SettingsBody = z.infer<typeof SettingsBody>;

const MailSettingsSchema = z
  .object({
    configured: z.boolean(),
    provider: z.enum(MAIL_PROVIDERS).nullable(),
    fromName: z.string().nullable(),
    fromAddress: z.string().nullable(),
    smtp: z
      .object({
        host: z.string(),
        port: z.number(),
        security: z.string(),
        username: z.string().nullable(),
      })
      .nullable(),
    mailgun: z.object({ domain: z.string(), region: z.string() }).nullable(),
    microsoft365: z.object({ tenantId: z.string(), clientId: z.string() }).nullable().optional(),
    hasSecret: z.boolean(),
    lastTest: z
      .object({ at: z.iso.datetime(), ok: z.boolean(), error: z.string().nullable() })
      .nullable(),
  })
  .meta({ id: 'MailSettings' });

const NEEDS_SECRET = new Set(['postmark', 'resend', 'sendgrid', 'mailgun', 'microsoft365']);

/**
 * Admin → Email (CLOUD-42): where outgoing mail goes. SMTP or an HTTP email
 * API; the password or key is sealed with a key derived from APP_SECRET and
 * never returned.
 */
export function mailAdminRoutes(
  db: Database,
  mailer: Mailer,
  appSecret: string,
  instanceName: string,
) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const admin = { config: { auth: 'admin' as const } };
    const tags = ['admin'];

    const load = () =>
      withSystem(db, async (tx) => (await tx.select().from(schema.mailer))[0] ?? null);

    /** Turns a form into a full config, reusing the saved secret when none was typed. */
    async function resolve(
      b: SettingsBody,
    ): Promise<{ config: MailConfig; settings: Record<string, unknown> }> {
      const saved = await load();
      let settings: Record<string, unknown> = {};
      if (b.provider === 'smtp') {
        if (!b.smtp) throw badRequest('SMTP needs a host, port and security setting');
        settings = { ...b.smtp, username: b.smtp.username || null };
      } else if (b.provider === 'mailgun') {
        if (!b.mailgun) throw badRequest('Mailgun needs a sending domain and region');
        settings = { ...b.mailgun };
      } else if (b.provider === 'microsoft365') {
        if (!b.microsoft365)
          throw badRequest('Microsoft 365 needs the tenant ID and the application (client) ID');
        settings = { ...b.microsoft365 };
      }
      const keep = saved && saved.provider === b.provider && saved.secret;
      const secret =
        b.secret ?? (keep ? openSecret(appSecret, saved.secret!, MAIL_SECRET_PURPOSE) : null);
      if (
        !secret &&
        (NEEDS_SECRET.has(b.provider) || (b.provider === 'smtp' && settings.username))
      ) {
        throw badRequest(
          b.provider === 'smtp'
            ? 'Enter the SMTP password'
            : b.provider === 'microsoft365'
              ? 'Enter the client secret'
              : 'Enter the API key',
        );
      }
      return {
        config: {
          provider: b.provider,
          fromName: b.fromName,
          fromAddress: b.fromAddress,
          settings: settings,
          secret,
        },
        settings,
      };
    }

    app.get(
      '/admin/mail',
      { ...admin, schema: { tags, response: { 200: MailSettingsSchema } } },
      async () => {
        const row = await load();
        const s = row?.settings ?? {};
        return {
          configured: row !== null,
          provider: row?.provider ?? null,
          fromName: row?.fromName ?? null,
          fromAddress: row?.fromAddress ?? null,
          smtp:
            row?.provider === 'smtp'
              ? {
                  host: String(s.host),
                  port: Number(s.port),
                  security: String(s.security),
                  username: (s.username as string | null) ?? null,
                }
              : null,
          mailgun:
            row?.provider === 'mailgun'
              ? { domain: String(s.domain), region: String(s.region) }
              : null,
          microsoft365:
            row?.provider === 'microsoft365'
              ? { tenantId: String(s.tenantId), clientId: String(s.clientId) }
              : null,
          hasSecret: !!row?.secret,
          lastTest: row?.lastTestAt
            ? {
                at: row.lastTestAt.toISOString(),
                ok: row.lastTestOk ?? false,
                error: row.lastTestError,
              }
            : null,
        };
      },
    );

    app.put(
      '/admin/mail',
      { ...admin, schema: { tags, summary: 'Save email settings', body: SettingsBody } },
      async (request, reply) => {
        const { config, settings } = await resolve(request.body);
        await withSystem(db, async (tx) => {
          const values = {
            provider: config.provider,
            fromName: config.fromName,
            fromAddress: config.fromAddress,
            settings,
            secret: config.secret
              ? sealSecret(appSecret, config.secret, MAIL_SECRET_PURPOSE)
              : null,
            updatedAt: new Date(),
          };
          await tx
            .insert(schema.mailer)
            .values({ singleton: true, ...values })
            .onConflictDoUpdate({ target: schema.mailer.singleton, set: values });
          await tx.insert(schema.auditEvents).values({
            action: 'mail.updated',
            actorUserId: requireAuth(request).user.id,
            resourceType: 'admin.mailer',
            details: {
              provider: config.provider,
              fromAddress: config.fromAddress,
              ...(request.body.secret && { secretChanged: true }),
            },
            ip: requestMeta(request).ip,
          });
        });
        mailer.invalidate();
        return reply.code(204).send();
      },
    );

    app.delete(
      '/admin/mail',
      { ...admin, schema: { tags, summary: 'Turn outgoing email off' } },
      async (request, reply) => {
        await withSystem(db, async (tx) => {
          await tx.delete(schema.mailer);
          await tx.insert(schema.auditEvents).values({
            action: 'mail.disabled',
            actorUserId: requireAuth(request).user.id,
            resourceType: 'admin.mailer',
            details: {},
            ip: requestMeta(request).ip,
          });
        });
        mailer.invalidate();
        return reply.code(204).send();
      },
    );

    app.post(
      '/admin/mail/test',
      {
        ...admin,
        config: { auth: 'admin', rateLimit: { max: 10, timeWindow: '1 minute' } },
        schema: {
          tags,
          summary: 'Send a test email, with the form’s settings or the saved ones',
          body: z.object({ to: z.email().max(320), settings: SettingsBody.optional() }),
          response: {
            200: z.object({ ok: z.boolean(), ms: z.number(), error: z.string().nullable() }),
          },
        },
      },
      async (request) => {
        const me = requireAuth(request).user;
        const config = request.body.settings
          ? (await resolve(request.body.settings)).config
          : await mailer.config();
        if (!config) throw badRequest('Email isn’t set up yet');
        const t = performance.now();
        let error: string | null = null;
        try {
          await deliver(config, messages.test(instanceName, request.body.to, me.displayName));
        } catch (err) {
          error = String((err as Error).message ?? err).slice(0, 300);
        }
        const ms = Math.round(performance.now() - t);
        // Record the result against the saved settings when that's what was tested.
        if (!request.body.settings) {
          await withSystem(db, (tx) =>
            tx
              .update(schema.mailer)
              .set({ lastTestAt: new Date(), lastTestOk: error === null, lastTestError: error }),
          );
        }
        return { ok: error === null, ms, error };
      },
    );

    done();
  };
}
