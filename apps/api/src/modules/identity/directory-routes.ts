import { DEPROVISION_MODES, GROUP_SYNC_MODES } from '@keepbox/db';
import type { DirectoryRow } from '@keepbox/directory';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requestMeta, requireAuth } from '../../auth.ts';
import type { DirectoryService } from './directory.ts';
import type { SsoService } from './sso.ts';

const Attr = z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/);
const Body = z.object({
  name: z.string().trim().min(1).max(60),
  url: z.string().trim().min(1).max(500),
  startTls: z.boolean().default(false),
  caCert: z.string().max(20_000).nullable().default(null),
  bindDn: z.string().trim().min(1).max(500),
  /** Omit to keep the stored password. */
  bindPassword: z.string().max(500).optional(),
  userBaseDn: z.string().trim().min(1).max(500),
  userFilter: z.string().max(1000).default('(objectClass=inetOrgPerson)'),
  loginAttribute: Attr.default('uid'),
  idAttribute: Attr.default('entryUUID'),
  emailAttribute: Attr.default('mail'),
  nameAttribute: Attr.default('cn'),
  groupBaseDn: z.string().max(500).nullable().default(null),
  groupFilter: z.string().max(1000).default('(objectClass=groupOfNames)'),
  groupMemberAttribute: Attr.default('member'),
  groupNameAttribute: Attr.default('cn'),
  groupSync: z.enum(GROUP_SYNC_MODES).default('off'),
  adminGroup: z.string().max(200).nullable().default(null),
  autoCreate: z.boolean().default(true),
  linkByEmail: z.boolean().default(false),
  deprovision: z.enum(DEPROVISION_MODES).default('disable'),
  syncIntervalMinutes: z.number().int().min(5).max(10080).default(60),
  enabled: z.boolean().default(true),
});
const Dto = Body.omit({ bindPassword: true }).extend({
  id: z.uuid(),
  lastSyncAt: z.iso.datetime().nullable(),
  lastSyncResult: z.string().nullable(),
  lastSyncError: z.string().nullable(),
});
const Account = z.object({
  id: z.uuid(),
  directoryName: z.string(),
  username: z.string().nullable(),
  email: z.string().nullable(),
  lastSignInAt: z.iso.datetime().nullable(),
});

const dto = (d: DirectoryRow) => ({
  id: d.id,
  name: d.name,
  url: d.url,
  startTls: d.startTls,
  caCert: d.caCert,
  bindDn: d.bindDn,
  userBaseDn: d.userBaseDn,
  userFilter: d.userFilter,
  loginAttribute: d.loginAttribute,
  idAttribute: d.idAttribute,
  emailAttribute: d.emailAttribute,
  nameAttribute: d.nameAttribute,
  groupBaseDn: d.groupBaseDn,
  groupFilter: d.groupFilter,
  groupMemberAttribute: d.groupMemberAttribute,
  groupNameAttribute: d.groupNameAttribute,
  groupSync: d.groupSync,
  adminGroup: d.adminGroup,
  autoCreate: d.autoCreate,
  linkByEmail: d.linkByEmail,
  deprovision: d.deprovision,
  syncIntervalMinutes: d.syncIntervalMinutes,
  enabled: d.enabled,
  lastSyncAt: d.lastSyncAt?.toISOString() ?? null,
  lastSyncResult: d.lastSyncResult,
  lastSyncError: d.lastSyncError,
});
const accountDto = (a: Awaited<ReturnType<DirectoryService['accountsOf']>>[number]) => ({
  id: a.id,
  directoryName: a.directoryName,
  username: a.username,
  email: a.email,
  lastSignInAt: a.lastSignInAt?.toISOString() ?? null,
});

/** LDAP / Active Directory (CLOUD-16): administration and connected directory accounts. */
export function directoryRoutes(directories: DirectoryService, sso: SsoService) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const admin = { config: { auth: 'admin' as const } };
    const user = { config: { auth: 'user' as const } };
    const tags = ['admin'];
    const id = z.object({ id: z.uuid() });

    /** Other ways someone can sign in (so they can't remove their last one). */
    const otherWays = async (userId: string) =>
      ((await sso.hasPassword(userId)) ? 1 : 0) + (await sso.identitiesOf(userId)).length;

    app.get(
      '/auth/methods',
      {
        config: { auth: 'public' },
        schema: {
          tags: ['auth'],
          summary: 'How people can sign in here (for the sign-in page)',
          response: {
            200: z.object({
              providers: z.array(z.object({ slug: z.string(), name: z.string() })),
              directory: z.boolean(),
            }),
          },
        },
      },
      async () => ({
        providers: await sso.enabledProviders(),
        directory: (await directories.enabledCount()) > 0,
      }),
    );

    app.get(
      '/auth/directories',
      {
        ...user,
        schema: {
          tags: ['auth'],
          summary: 'Directories you can connect, and your connected directory accounts',
          response: {
            200: z.object({
              directories: z.array(z.object({ id: z.uuid(), name: z.string() })),
              accounts: z.array(Account),
            }),
          },
        },
      },
      async (request) => {
        const me = requireAuth(request).user.id;
        return {
          directories: (await directories.list())
            .filter((d) => d.enabled)
            .map((d) => ({ id: d.id, name: d.name })),
          accounts: (await directories.accountsOf(me)).map(accountDto),
        };
      },
    );

    app.post(
      '/auth/directories/:id/link',
      {
        config: { auth: 'user', rateLimit: { max: 10, timeWindow: '1 minute' } },
        schema: {
          tags: ['auth'],
          summary: 'Connect your directory account (proves you know its password)',
          params: id,
          body: z.object({
            username: z.string().trim().min(1).max(254),
            password: z.string().min(1).max(500),
          }),
        },
      },
      async (request, reply) => {
        await directories.link(
          requireAuth(request).user.id,
          request.params.id,
          request.body.username,
          request.body.password,
          requestMeta(request),
        );
        return reply.code(204).send();
      },
    );

    app.delete(
      '/auth/directory-accounts/:id',
      {
        ...user,
        schema: { tags: ['auth'], summary: 'Disconnect a directory account', params: id },
      },
      async (request, reply) => {
        const me = requireAuth(request).user.id;
        await directories.unlink(me, request.params.id, {
          selfService: true,
          otherWays: await otherWays(me),
        });
        return reply.code(204).send();
      },
    );

    app.get(
      '/admin/directories',
      { ...admin, schema: { tags, response: { 200: z.array(Dto) } } },
      async () => (await directories.list()).map(dto),
    );

    app.post(
      '/admin/directories',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Add an LDAP / Active Directory directory',
          body: Body,
          response: { 201: Dto },
        },
      },
      async (request, reply) => {
        const row = await directories.save(null, request.body);
        await sso.recordAdmin(
          requireAuth(request).user.id,
          'directory.created',
          row.name,
          requestMeta(request).ip,
        );
        return reply.code(201).send(dto(row));
      },
    );

    app.put(
      '/admin/directories/:id',
      { ...admin, schema: { tags, params: id, body: Body, response: { 200: Dto } } },
      async (request) => {
        const row = await directories.save(request.params.id, request.body);
        await sso.recordAdmin(
          requireAuth(request).user.id,
          'directory.updated',
          row.name,
          requestMeta(request).ip,
        );
        return dto(row);
      },
    );

    app.delete(
      '/admin/directories/:id',
      { ...admin, schema: { tags, params: id } },
      async (request, reply) => {
        await directories.remove(request.params.id);
        await sso.recordAdmin(
          requireAuth(request).user.id,
          'directory.deleted',
          request.params.id,
          requestMeta(request).ip,
        );
        return reply.code(204).send();
      },
    );

    app.post(
      '/admin/directories/:id/test',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Check the connection and count what the settings find',
          params: id,
          response: {
            200: z.object({ people: z.number(), groups: z.number(), sample: z.array(z.string()) }),
          },
        },
      },
      (request) => directories.test(request.params.id),
    );

    app.post(
      '/admin/directories/:id/sync',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Sync now',
          params: id,
          response: {
            200: z.object({
              people: z.number(),
              updated: z.number(),
              disabled: z.number(),
              reenabled: z.number(),
              groupChanges: z.number(),
            }),
          },
        },
      },
      (request) => directories.sync(request.params.id),
    );

    app.get(
      '/admin/users/:id/directory-accounts',
      { ...admin, schema: { tags, params: id, response: { 200: z.array(Account) } } },
      async (request) => (await directories.accountsOf(request.params.id)).map(accountDto),
    );

    app.delete(
      '/admin/users/:id/directory-accounts/:accountId',
      { ...admin, schema: { tags, params: z.object({ id: z.uuid(), accountId: z.uuid() }) } },
      async (request, reply) => {
        await directories.unlink(request.params.id, request.params.accountId, {
          selfService: false,
          otherWays: 1,
        });
        await sso.recordAdmin(
          requireAuth(request).user.id,
          'user.identity.unlinked',
          request.params.id,
          requestMeta(request).ip,
        );
        return reply.code(204).send();
      },
    );
    done();
  };
}
