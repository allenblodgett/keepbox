import {
  createGroup,
  createTeamSpace,
  deleteGroup,
  deleteTeamSpace,
  listGroupMembers,
  listSpaceMembers,
  renameSpace,
  updateGroup,
  grantAccess,
  listAccess,
  RESOURCE_TYPES,
  removeGroupMember,
  removeSpaceMember,
  revokeGrant,
  setGroupMember,
  setSpaceMember,
  setSpaceSharing,
  spaceSharing,
  type ResourceTokens,
} from '@keepbox/authz';
import { ROLES, schema, withPrincipal, withSystem, type Database, type Tx } from '@keepbox/db';
import { asc, eq, ilike, or, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { notFound } from '../../http-error.ts';

const Role = z.enum(ROLES);
const GrantableType = z.enum(['files.node', 'media.asset', 'media.album', 'documents.document']);
const Principal = z.object({ principalType: z.enum(['user', 'group']), principalId: z.uuid() });

const AccessEntrySchema = z
  .object({
    source: z.enum(['space', 'grant']),
    grantId: z.uuid().nullable(),
    principalType: z.enum(['user', 'group', 'link']),
    principalId: z.uuid(),
    name: z.string(),
    role: Role,
    expiresAt: z.iso.datetime().nullable(),
    /** Paused by the space's sharing rules (CLOUD-66): gives no access until sharing is on again. */
    suspended: z.boolean(),
  })
  .meta({ id: 'AccessEntry' });

const SwitchSchema = z.object({
  installation: z.boolean(),
  space: z.boolean(),
  allowed: z.boolean(),
});
const SpaceSharingSchema = z
  .object({ personal: z.boolean(), links: SwitchSchema, shares: SwitchSchema })
  .meta({ id: 'SpaceSharing' });

/**
 * Spaces, groups, sharing and resource tokens (CLOUD-17). Every handler runs
 * in the caller's `withPrincipal` transaction. The engine authorizes, and
 * row-level security backs it up.
 */
export function authzRoutes(db: Database, tokens: ResourceTokens) {
  return (instance: FastifyInstance) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const asCaller = <T>(request: FastifyRequest, fn: (tx: Tx) => Promise<T>) =>
      withPrincipal(db, requireAuth(request).user.id, fn);

    // ---- spaces -------------------------------------------------------------
    app.get(
      '/spaces',
      {
        ...user,
        schema: {
          tags: ['spaces'],
          summary: 'Spaces you belong to, with your role',
          response: {
            200: z.array(
              z.object({
                id: z.uuid(),
                kind: z.enum(['personal', 'team']),
                name: z.string(),
                role: Role,
                /** The page the space opens on (CLOUD-65), if it has one. */
                homePageId: z.uuid().nullable(),
              }),
            ),
          },
        },
      },
      (request) =>
        asCaller(request, async (tx) => {
          const rows = await tx.execute<{
            id: string;
            kind: 'personal' | 'team';
            name: string;
            role: z.infer<typeof Role>;
            home_page_id: string | null;
          }>(sql`
            select s.id, s.kind, s.name, authz.effective_role('authz.space', s.id) as role,
              (select p.id from pages.pages p
                where p.space_id = s.id and p.is_home = 1 and p.trashed_at is null) as home_page_id
            from authz.spaces s order by s.kind, lower(s.name)`);
          return rows.map(({ home_page_id, ...r }) => ({ ...r, homePageId: home_page_id }));
        }),
    );

    app.post(
      '/spaces',
      {
        ...user,
        schema: {
          tags: ['spaces'],
          body: z.object({ name: z.string().trim().min(1).max(100) }),
          response: { 201: z.object({ id: z.uuid() }) },
        },
      },
      async (request, reply) => {
        const id = await asCaller(request, (tx) => createTeamSpace(tx, request.body.name));
        return reply.code(201).send({ id });
      },
    );

    app.put(
      '/spaces/:spaceId/members',
      {
        ...user,
        schema: {
          tags: ['spaces'],
          params: z.object({ spaceId: z.uuid() }),
          body: Principal.extend({ role: Role }),
        },
      },
      async (request, reply) => {
        const { principalType, principalId, role } = request.body;
        await asCaller(request, (tx) =>
          setSpaceMember(
            tx,
            request.params.spaceId,
            { type: principalType, id: principalId },
            role,
          ),
        );
        return reply.code(204).send();
      },
    );

    app.delete(
      '/spaces/:spaceId/members/:principalId',
      {
        ...user,
        schema: {
          tags: ['spaces'],
          params: z.object({ spaceId: z.uuid(), principalId: z.uuid() }),
        },
      },
      async (request, reply) => {
        await asCaller(request, (tx) =>
          removeSpaceMember(tx, request.params.spaceId, request.params.principalId),
        );
        return reply.code(204).send();
      },
    );

    const MemberSchema = z.object({
      principalType: z.enum(['user', 'group']),
      principalId: z.uuid(),
      name: z.string(),
      detail: z.string().nullable(),
      role: Role,
    });

    app.get(
      '/spaces/:spaceId',
      {
        ...user,
        schema: {
          tags: ['spaces'],
          summary: 'A space with your role, its members, and its limits',
          params: z.object({ spaceId: z.uuid() }),
          response: {
            200: z.object({
              id: z.uuid(),
              kind: z.enum(['personal', 'team']),
              name: z.string(),
              role: Role.nullable(),
              canManage: z.boolean(),
              members: z.array(MemberSchema),
              quotaBytes: z.number().nullable(),
              storagePool: z.string().nullable(),
              /** Sharing rules in this space (CLOUD-66). */
              sharing: SpaceSharingSchema,
            }),
          },
        },
      },
      (request) =>
        asCaller(request, async (tx) => {
          const members = await listSpaceMembers(tx, request.params.spaceId);
          const [row] = await tx.execute<{
            id: string;
            kind: 'personal' | 'team';
            name: string;
            role: z.infer<typeof Role> | null;
            quota_bytes: string | null;
            storage_pool: string | null;
          }>(sql`
            select s.id, s.kind, s.name, s.quota_bytes, s.storage_pool,
              authz.effective_role('authz.space', s.id) as role
            from authz.spaces s where s.id = ${request.params.spaceId}::uuid`);
          // Administrators who aren't members can't read the row through RLS.
          const space =
            row ??
            (await withSystem(db, async (sys) => {
              const [r] = await sys
                .select()
                .from(schema.spaces)
                .where(eq(schema.spaces.id, request.params.spaceId));
              return r
                ? {
                    id: r.id,
                    kind: r.kind,
                    name: r.name,
                    role: null,
                    quota_bytes: r.quotaBytes === null ? null : String(r.quotaBytes),
                    storage_pool: r.storagePool,
                  }
                : undefined;
            }));
          if (!space) throw notFound();
          const isAdmin = requireAuth(request).user.isAdmin;
          return {
            id: space.id,
            kind: space.kind,
            name: space.name,
            role: space.role,
            canManage: space.kind === 'team' && (space.role === 'owner' || isAdmin),
            members,
            quotaBytes: space.quota_bytes === null ? null : Number(space.quota_bytes),
            storagePool: space.storage_pool,
            sharing: await spaceSharing(tx, space.id),
          };
        }),
    );

    app.patch(
      '/spaces/:spaceId',
      {
        ...user,
        schema: {
          tags: ['spaces'],
          summary: 'Rename a team space (owners and administrators)',
          params: z.object({ spaceId: z.uuid() }),
          body: z.object({ name: z.string().trim().min(1).max(100) }),
        },
      },
      async (request, reply) => {
        await asCaller(request, (tx) => renameSpace(tx, request.params.spaceId, request.body.name));
        return reply.code(204).send();
      },
    );

    app.patch(
      '/spaces/:spaceId/sharing',
      {
        ...user,
        schema: {
          tags: ['spaces'],
          summary:
            'Turn public links or sharing with people on or off in a team space (owners and administrators)',
          params: z.object({ spaceId: z.uuid() }),
          body: z.object({ links: z.boolean().optional(), shares: z.boolean().optional() }),
          response: { 200: SpaceSharingSchema },
        },
      },
      (request) =>
        asCaller(request, (tx) => setSpaceSharing(tx, request.params.spaceId, request.body)),
    );

    app.delete(
      '/spaces/:spaceId',
      {
        ...user,
        schema: {
          tags: ['spaces'],
          summary: 'Delete a team space and everything in it (owners and administrators)',
          params: z.object({ spaceId: z.uuid() }),
        },
      },
      async (request, reply) => {
        await asCaller(request, (tx) => deleteTeamSpace(tx, request.params.spaceId));
        return reply.code(204).send();
      },
    );

    // ---- groups ---------------------------------------------------------------
    app.get(
      '/groups',
      {
        ...user,
        schema: {
          tags: ['groups'],
          response: {
            200: z.array(
              z.object({
                id: z.uuid(),
                name: z.string(),
                description: z.string().nullable(),
                memberCount: z.number(),
                isMember: z.boolean(),
              }),
            ),
          },
        },
      },
      (request) =>
        asCaller(request, async (tx) => {
          const me = requireAuth(request).user.id;
          const rows = await tx
            .select({
              id: schema.groups.id,
              name: schema.groups.name,
              description: schema.groups.description,
            })
            .from(schema.groups)
            .orderBy(asc(schema.groups.name));
          const counts = await withSystem(db, (sys) =>
            sys.execute<{ group_id: string; n: number; mine: boolean }>(sql`
              select group_id, count(*)::int as n, bool_or(user_id = ${me}::uuid) as mine
              from authz.group_members group by group_id`),
          );
          return rows.map((g) => {
            const c = counts.find((x) => x.group_id === g.id);
            return { ...g, memberCount: c?.n ?? 0, isMember: c?.mine ?? false };
          });
        }),
    );

    app.patch(
      '/groups/:groupId',
      {
        ...user,
        schema: {
          tags: ['groups'],
          summary: 'Rename or describe a group (administrators)',
          params: z.object({ groupId: z.uuid() }),
          body: z.object({
            name: z.string().trim().min(1).max(100).optional(),
            description: z.string().max(500).nullable().optional(),
          }),
        },
      },
      async (request, reply) => {
        await asCaller(request, (tx) =>
          updateGroup(tx, request.params.groupId, {
            ...(request.body.name !== undefined && { name: request.body.name }),
            ...(request.body.description !== undefined && {
              description: request.body.description,
            }),
          }),
        );
        return reply.code(204).send();
      },
    );

    app.delete(
      '/groups/:groupId',
      {
        ...user,
        schema: {
          tags: ['groups'],
          summary: 'Delete a group and the access it gave (administrators)',
          params: z.object({ groupId: z.uuid() }),
        },
      },
      async (request, reply) => {
        await asCaller(request, (tx) => deleteGroup(tx, request.params.groupId));
        return reply.code(204).send();
      },
    );

    app.get(
      '/groups/:groupId/members',
      {
        ...user,
        schema: {
          tags: ['groups'],
          params: z.object({ groupId: z.uuid() }),
          response: {
            200: z.array(
              z.object({
                userId: z.uuid(),
                displayName: z.string(),
                email: z.string(),
                role: z.enum(['member', 'manager']),
              }),
            ),
          },
        },
      },
      (request) => asCaller(request, (tx) => listGroupMembers(tx, request.params.groupId)),
    );

    app.post(
      '/groups',
      {
        ...user,
        schema: {
          tags: ['groups'],
          summary: 'Create a group (administrators)',
          body: z.object({
            name: z.string().trim().min(1).max(100),
            description: z.string().max(500).optional(),
          }),
          response: { 201: z.object({ id: z.uuid(), name: z.string() }) },
        },
      },
      async (request, reply) => {
        const g = await asCaller(request, (tx) =>
          createGroup(tx, request.body.name, request.body.description),
        );
        return reply.code(201).send({ id: g.id, name: g.name });
      },
    );

    app.put(
      '/groups/:groupId/members/:userId',
      {
        ...user,
        schema: {
          tags: ['groups'],
          params: z.object({ groupId: z.uuid(), userId: z.uuid() }),
          body: z.object({ role: z.enum(['member', 'manager']).default('member') }),
        },
      },
      async (request, reply) => {
        await asCaller(request, (tx) =>
          setGroupMember(tx, request.params.groupId, request.params.userId, request.body.role),
        );
        return reply.code(204).send();
      },
    );

    app.delete(
      '/groups/:groupId/members/:userId',
      {
        ...user,
        schema: { tags: ['groups'], params: z.object({ groupId: z.uuid(), userId: z.uuid() }) },
      },
      async (request, reply) => {
        await asCaller(request, (tx) =>
          removeGroupMember(tx, request.params.groupId, request.params.userId),
        );
        return reply.code(204).send();
      },
    );

    // ---- people directory (for the share dialog) ------------------------------
    app.get(
      '/directory/users',
      {
        ...user,
        schema: {
          tags: ['sharing'],
          summary: 'Find people on this installation to share with',
          querystring: z.object({ q: z.string().trim().min(2).max(100) }),
          response: {
            200: z.array(z.object({ id: z.uuid(), displayName: z.string(), email: z.string() })),
          },
        },
      },
      (request) =>
        asCaller(request, (tx) => {
          const pattern = `%${request.query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
          return tx
            .select({
              id: schema.users.id,
              displayName: schema.users.displayName,
              email: schema.users.email,
            })
            .from(schema.users)
            .where(
              sql`${schema.users.status} = 'active' and (${or(ilike(schema.users.displayName, pattern), ilike(schema.users.email, pattern))})`,
            )
            .orderBy(asc(schema.users.displayName))
            .limit(20);
        }),
    );

    // ---- sharing ---------------------------------------------------------------
    const resourceParams = z.object({ type: GrantableType, id: z.uuid() });

    app.get(
      '/access/:type/:id',
      {
        ...user,
        schema: {
          tags: ['sharing'],
          summary: 'Who has access (editors and owners)',
          params: resourceParams,
          response: { 200: z.array(AccessEntrySchema) },
        },
      },
      (request) =>
        asCaller(request, async (tx) =>
          (await listAccess(tx, request.params)).map((e) => ({
            source: e.source,
            grantId: e.grantId,
            principalType: e.principalType,
            principalId: e.principalId,
            name: e.name,
            role: e.role,
            expiresAt: e.expiresAt ? new Date(e.expiresAt).toISOString() : null,
            suspended: e.suspended,
          })),
        ),
    );

    app.post(
      '/access/:type/:id',
      {
        ...user,
        schema: {
          tags: ['sharing'],
          summary: 'Share with a person or group',
          params: resourceParams,
          body: Principal.extend({ role: Role, expiresAt: z.iso.datetime().nullable().optional() }),
          response: { 200: z.object({ grantId: z.uuid() }) },
        },
      },
      (request) =>
        asCaller(request, async (tx) => {
          const { principalType, principalId, role, expiresAt } = request.body;
          const g = await grantAccess(
            tx,
            request.params,
            { type: principalType, id: principalId },
            role,
            {
              expiresAt: expiresAt ? new Date(expiresAt) : null,
            },
          );
          return { grantId: g.id };
        }),
    );

    app.delete(
      '/access/grants/:grantId',
      { ...user, schema: { tags: ['sharing'], params: z.object({ grantId: z.uuid() }) } },
      async (request, reply) => {
        await asCaller(request, (tx) => revokeGrant(tx, request.params.grantId));
        return reply.code(204).send();
      },
    );

    // ---- resource tokens ------------------------------------------------------------
    app.post(
      '/tokens',
      {
        ...user,
        schema: {
          tags: ['sharing'],
          summary: 'Short-lived token for one resource (previews, realtime sessions)',
          body: z.object({
            resourceType: z.enum(RESOURCE_TYPES),
            resourceId: z.uuid(),
            action: z.enum(['preview', 'download', 'edit', 'comment']),
          }),
          response: { 200: z.object({ token: z.string(), expiresAt: z.iso.datetime() }) },
        },
      },
      (request) =>
        asCaller(request, async (tx) => {
          const { resourceType, resourceId, action } = request.body;
          const { token, claims } = await tokens.mint(tx, action, {
            type: resourceType,
            id: resourceId,
          });
          return { token, expiresAt: new Date(claims.exp * 1000).toISOString() };
        }),
    );
  };
}
