import { revokeSharesOfLostAccess } from '@keepbox/authz';
import { schema, withSystem, type Database, type Tx } from '@keepbox/db';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requestMeta, requireAuth } from '../../auth.ts';
import { badRequest, conflict, notFound } from '../../http-error.ts';
import { generateTemporaryPassword, hashPassword } from '../identity/crypto.ts';

const PersonSchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    displayName: z.string(),
    isAdmin: z.boolean(),
    status: z.enum(['active', 'disabled']),
    mfaEnabled: z.boolean(),
    mustChangePassword: z.boolean(),
    locked: z.boolean(),
    lastSignInAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    space: z
      .object({
        id: z.uuid(),
        usedBytes: z.number(),
        quotaBytes: z.number().nullable(),
        storagePool: z.string().nullable(),
      })
      .nullable(),
    groups: z.array(z.object({ id: z.uuid(), name: z.string() })),
  })
  .meta({ id: 'Person' });

const AdminSpaceSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(['personal', 'team']),
    name: z.string(),
    owners: z.array(z.string()),
    members: z.number(),
    usedBytes: z.number(),
    quotaBytes: z.number().nullable(),
    storagePool: z.string().nullable(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'AdminSpace' });

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

/** Bytes of distinct blobs referenced by a space's versions (same rule as quotas). */
const usedBytes = (spaceIdSql: ReturnType<typeof sql>) => sql<string>`(
  select coalesce(sum(b.size_bytes), 0) from storage.blobs b where b.key in (
    select v.blob_key from files.versions v join files.nodes n on n.id = v.node_id
    where n.space_id = ${spaceIdSql}
    union select a.blob_key from media.assets a where a.space_id = ${spaceIdSql}))`;

/**
 * Admin → People and Spaces (CLOUD-42). Everything runs in the system
 * context with an explicit administrator check (the route's `admin` auth),
 * and every change is written to the audit log in the same transaction.
 * The last active administrator can never be demoted, disabled or deleted.
 */
export function peopleAdminRoutes(db: Database) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const admin = { config: { auth: 'admin' as const } };
    const tags = ['admin'];

    const audit = (
      tx: Tx,
      request: FastifyRequest,
      action: string,
      resource: { type: string; id: string },
      details: Record<string, unknown>,
    ) =>
      tx.insert(schema.auditEvents).values({
        action,
        actorUserId: requireAuth(request).user.id,
        resourceType: resource.type,
        resourceId: resource.id,
        details,
        ip: requestMeta(request).ip,
      });

    /**
     * Signs the person out everywhere: sessions, apps and access tokens, and
     * connected OAuth apps too (their refresh tokens would otherwise mint new
     * sessions, including after a disabled account is enabled again).
     */
    const revokeSessions = async (tx: Tx, userId: string, reason: string) => {
      await tx
        .update(schema.sessions)
        .set({ revokedAt: new Date(), revokeReason: reason })
        .where(and(eq(schema.sessions.userId, userId), sql`${schema.sessions.revokedAt} is null`));
      await tx
        .update(schema.oauthGrants)
        .set({ revokedAt: new Date(), revokeReason: reason })
        .where(
          and(eq(schema.oauthGrants.userId, userId), sql`${schema.oauthGrants.revokedAt} is null`),
        );
    };

    async function loadUser(tx: Tx, id: string) {
      const [u] = await tx.select().from(schema.users).where(eq(schema.users.id, id));
      if (!u) throw notFound('No such person');
      return u;
    }

    /** Refuses a change that would leave no active administrator. */
    async function assertAnotherAdmin(tx: Tx, userId: string) {
      const [row] = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from identity.users
        where is_admin and status = 'active' and id <> ${userId}::uuid`);
      if ((row?.n ?? 0) === 0)
        throw conflict(
          'This is the last active administrator. Make someone else an administrator first.',
        );
    }

    async function assertPool(tx: Tx, poolId: string | null | undefined) {
      if (!poolId) return;
      const [pool] = await tx.select().from(schema.pools).where(eq(schema.pools.id, poolId));
      if (!pool) throw badRequest('No such storage pool');
      if (!pool.acceptingWrites) throw conflict('That pool is paused for new files');
    }

    async function listPeople(tx: Tx, where: ReturnType<typeof sql>) {
      const rows = await tx.execute<{
        id: string;
        email: string;
        display_name: string;
        is_admin: boolean;
        status: 'active' | 'disabled';
        must_change_password: boolean;
        locked_until: string | null;
        last_sign_in_at: string | null;
        created_at: string;
        mfa: boolean;
        space_id: string | null;
        quota_bytes: string | null;
        storage_pool: string | null;
        used: string;
        groups: { id: string; name: string }[] | null;
      }>(sql`
        select u.id, u.email, u.display_name, u.is_admin, u.status, u.must_change_password,
          u.locked_until, u.last_sign_in_at, u.created_at,
          exists (select 1 from identity.mfa_factors f where f.user_id = u.id and f.verified_at is not null) as mfa,
          s.id as space_id, s.quota_bytes, s.storage_pool,
          ${usedBytes(sql`s.id`)} as used,
          (select json_agg(json_build_object('id', g.id, 'name', g.name) order by lower(g.name))
             from authz.group_members gm join authz.groups g on g.id = gm.group_id
             where gm.user_id = u.id) as groups
        from identity.users u
        left join authz.spaces s on s.kind = 'personal' and s.owner_user_id = u.id
        where ${where}
        order by lower(u.display_name)
        limit 500`);
      return rows.map((r) => ({
        id: r.id,
        email: r.email,
        displayName: r.display_name,
        isAdmin: r.is_admin,
        status: r.status,
        mfaEnabled: r.mfa,
        mustChangePassword: r.must_change_password,
        locked: r.locked_until !== null && new Date(r.locked_until).getTime() > Date.now(),
        lastSignInAt: iso(r.last_sign_in_at),
        createdAt: iso(r.created_at)!,
        space: r.space_id
          ? {
              id: r.space_id,
              usedBytes: Number(r.used),
              quotaBytes: r.quota_bytes === null ? null : Number(r.quota_bytes),
              storagePool: r.storage_pool,
            }
          : null,
        groups: r.groups ?? [],
      }));
    }

    // ---- people ---------------------------------------------------------------
    app.get(
      '/admin/users',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Everyone on this installation',
          querystring: z.object({
            q: z.string().trim().max(100).optional(),
            status: z.enum(['active', 'disabled']).optional(),
          }),
          response: { 200: z.array(PersonSchema) },
        },
      },
      (request) =>
        withSystem(db, (tx) => {
          const { q, status } = request.query;
          const pattern = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
          return listPeople(
            tx,
            sql`${pattern === null ? sql`true` : sql`(u.email ilike ${pattern} or u.display_name ilike ${pattern})`}
              and ${status ? sql`u.status = ${status}` : sql`true`}`,
          );
        }),
    );

    app.patch(
      '/admin/users/:id',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Change a person’s details, role, status, quota or storage',
          params: z.object({ id: z.uuid() }),
          body: z.object({
            displayName: z.string().trim().min(1).max(100).optional(),
            email: z.email().max(320).optional(),
            isAdmin: z.boolean().optional(),
            status: z.enum(['active', 'disabled']).optional(),
            quotaBytes: z.number().int().nonnegative().nullable().optional(),
            storagePool: z.string().nullable().optional(),
          }),
          response: { 200: PersonSchema },
        },
      },
      (request) =>
        withSystem(db, async (tx) => {
          const b = request.body;
          const me = requireAuth(request).user.id;
          const user = await loadUser(tx, request.params.id);
          if (b.status === 'disabled' && user.id === me)
            throw conflict('You can’t disable your own account');
          if ((b.isAdmin === false && user.isAdmin) || (b.status === 'disabled' && user.isAdmin)) {
            await assertAnotherAdmin(tx, user.id);
          }
          if (b.email && b.email.toLowerCase() !== user.email.toLowerCase()) {
            const [dup] = await tx
              .select({ id: schema.users.id })
              .from(schema.users)
              .where(
                and(
                  sql`lower(${schema.users.email}) = ${b.email.toLowerCase()}`,
                  ne(schema.users.id, user.id),
                ),
              );
            if (dup) throw conflict('Another account already uses that email');
          }
          await assertPool(tx, b.storagePool);

          const changes = {
            ...(b.displayName !== undefined && { displayName: b.displayName }),
            ...(b.email !== undefined && { email: b.email.trim() }),
            ...(b.isAdmin !== undefined && { isAdmin: b.isAdmin }),
            ...(b.status !== undefined && { status: b.status }),
          };
          if (Object.keys(changes).length) {
            await tx
              .update(schema.users)
              .set({ ...changes, updatedAt: new Date() })
              .where(eq(schema.users.id, user.id));
          }
          if (b.status === 'disabled' && user.status !== 'disabled')
            await revokeSessions(tx, user.id, 'disabled_by_admin');
          if (b.quotaBytes !== undefined || b.storagePool !== undefined) {
            await tx
              .update(schema.spaces)
              .set({
                ...(b.quotaBytes !== undefined && { quotaBytes: b.quotaBytes }),
                ...(b.storagePool !== undefined && { storagePool: b.storagePool }),
              })
              .where(
                and(eq(schema.spaces.kind, 'personal'), eq(schema.spaces.ownerUserId, user.id)),
              );
          }
          const action =
            b.status === 'disabled' && user.status === 'active'
              ? 'user.disabled'
              : b.status === 'active' && user.status === 'disabled'
                ? 'user.enabled'
                : 'user.updated';
          await audit(tx, request, action, { type: 'identity.user', id: user.id }, { ...b });
          const [person] = await listPeople(tx, sql`u.id = ${user.id}::uuid`);
          return person!;
        }),
    );

    app.post(
      '/admin/users/:id/reset-password',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Issue a temporary password (shown once); signs the person out everywhere',
          params: z.object({ id: z.uuid() }),
          response: { 200: z.object({ temporaryPassword: z.string() }) },
        },
      },
      async (request) => {
        const temporaryPassword = generateTemporaryPassword();
        const hash = await hashPassword(temporaryPassword);
        await withSystem(db, async (tx) => {
          const user = await loadUser(tx, request.params.id);
          await tx
            .insert(schema.passwordCredentials)
            .values({ userId: user.id, hash })
            .onConflictDoUpdate({
              target: schema.passwordCredentials.userId,
              set: { hash, updatedAt: new Date() },
            });
          await tx
            .update(schema.users)
            .set({ mustChangePassword: true, failedLoginCount: 0, lockedUntil: null })
            .where(eq(schema.users.id, user.id));
          await revokeSessions(tx, user.id, 'password_reset_by_admin');
          await audit(
            tx,
            request,
            'user.password_reset',
            { type: 'identity.user', id: user.id },
            {},
          );
        });
        return { temporaryPassword };
      },
    );

    app.post(
      '/admin/users/:id/reset-mfa',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Remove two-step verification (for a lost phone); signs the person out',
          params: z.object({ id: z.uuid() }),
        },
      },
      (request, reply) =>
        withSystem(db, async (tx) => {
          const user = await loadUser(tx, request.params.id);
          await tx.delete(schema.mfaFactors).where(eq(schema.mfaFactors.userId, user.id));
          await tx.delete(schema.recoveryCodes).where(eq(schema.recoveryCodes.userId, user.id));
          await revokeSessions(tx, user.id, 'mfa_reset_by_admin');
          await audit(tx, request, 'user.mfa_reset', { type: 'identity.user', id: user.id }, {});
          return reply.code(204).send();
        }),
    );

    app.delete(
      '/admin/users/:id',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Delete a person and their personal files',
          params: z.object({ id: z.uuid() }),
        },
      },
      (request, reply) =>
        withSystem(db, async (tx) => {
          const user = await loadUser(tx, request.params.id);
          if (user.id === requireAuth(request).user.id)
            throw conflict('You can’t delete your own account');
          if (user.isAdmin) await assertAnotherAdmin(tx, user.id);
          const orphaned = await tx.execute<{ name: string }>(sql`
            select s.name from authz.space_members m join authz.spaces s on s.id = m.space_id
            where s.kind = 'team' and m.principal_id = ${user.id}::uuid and m.role = 'owner'
              and not exists (select 1 from authz.space_members o
                where o.space_id = m.space_id and o.role = 'owner' and o.principal_id <> ${user.id}::uuid)`);
          if (orphaned.length) {
            throw conflict(
              `${user.displayName} is the only owner of ${orphaned.map((o) => `“${o.name}”`).join(', ')}. Add another owner first.`,
            );
          }
          // Space memberships and shares point at principals without foreign keys.
          await tx.delete(schema.spaceMembers).where(eq(schema.spaceMembers.principalId, user.id));
          await tx.delete(schema.grants).where(eq(schema.grants.principalId, user.id));
          // Shares they made on team-space files go too (security review M2).
          await revokeSharesOfLostAccess(tx, [user.id], {
            actorId: requireAuth(request).user.id,
          });
          // Public links they created stop working too (team-space files stay put).
          const links = await tx
            .update(schema.links)
            .set({ revokedAt: new Date() })
            .where(and(eq(schema.links.createdBy, user.id), isNull(schema.links.revokedAt)))
            .returning({ id: schema.links.id });
          if (links.length) {
            await tx.delete(schema.grants).where(
              inArray(
                schema.grants.principalId,
                links.map((l) => l.id),
              ),
            );
          }
          await tx.delete(schema.users).where(eq(schema.users.id, user.id));
          await audit(
            tx,
            request,
            'user.deleted',
            { type: 'identity.user', id: user.id },
            {
              email: user.email,
              displayName: user.displayName,
              linksRevoked: links.length,
            },
          );
          return reply.code(204).send();
        }),
    );

    // ---- spaces ------------------------------------------------------------------
    app.get(
      '/admin/spaces',
      {
        ...admin,
        schema: {
          tags,
          summary: 'All team spaces (or personal ones too)',
          querystring: z.object({ kind: z.enum(['team', 'personal', 'all']).default('team') }),
          response: { 200: z.array(AdminSpaceSchema) },
        },
      },
      (request) =>
        withSystem(db, async (tx) => {
          const kind = request.query.kind;
          const rows = await tx.execute<{
            id: string;
            kind: 'team' | 'personal';
            name: string;
            owners: string[] | null;
            members: number;
            used: string;
            quota_bytes: string | null;
            storage_pool: string | null;
            created_at: string;
          }>(sql`
            select s.id, s.kind, s.name, s.quota_bytes, s.storage_pool, s.created_at,
              (select count(*)::int from authz.space_members m where m.space_id = s.id) as members,
              (select array_agg(coalesce(u.display_name, g.name) order by 1)
                 from authz.space_members m
                 left join identity.users u on m.principal_type = 'user' and u.id = m.principal_id
                 left join authz.groups g on m.principal_type = 'group' and g.id = m.principal_id
                 where m.space_id = s.id and m.role = 'owner') as owners,
              ${usedBytes(sql`s.id`)} as used
            from authz.spaces s
            where ${kind === 'all' ? sql`true` : sql`s.kind = ${kind}`}
            order by lower(s.name) limit 500`);
          return rows.map((r) => ({
            id: r.id,
            kind: r.kind,
            name: r.name,
            owners: r.owners ?? [],
            members: r.members,
            usedBytes: Number(r.used),
            quotaBytes: r.quota_bytes === null ? null : Number(r.quota_bytes),
            storagePool: r.storage_pool,
            createdAt: iso(r.created_at)!,
          }));
        }),
    );

    app.patch(
      '/admin/spaces/:id',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Set a space’s quota or storage pool',
          params: z.object({ id: z.uuid() }),
          body: z.object({
            quotaBytes: z.number().int().nonnegative().nullable().optional(),
            storagePool: z.string().nullable().optional(),
          }),
        },
      },
      (request, reply) =>
        withSystem(db, async (tx) => {
          const b = request.body;
          await assertPool(tx, b.storagePool);
          const [space] = await tx
            .update(schema.spaces)
            .set({
              ...(b.quotaBytes !== undefined && { quotaBytes: b.quotaBytes }),
              ...(b.storagePool !== undefined && { storagePool: b.storagePool }),
            })
            .where(eq(schema.spaces.id, request.params.id))
            .returning({ id: schema.spaces.id });
          if (!space) throw notFound('No such space');
          await audit(
            tx,
            request,
            'space.limits.updated',
            { type: 'authz.space', id: space.id },
            { ...b },
          );
          return reply.code(204).send();
        }),
    );

    done();
  };
}
