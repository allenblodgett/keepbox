import { elevated, schema, type Role, type Tx } from '@keepbox/db';
import { publishEvent } from '@keepbox/queue';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { forbidden, invalid, notFound } from './errors.ts';
import { isUnsafeName } from './names.ts';
import {
  ACTIONS,
  roleAllows,
  roleRank,
  type Action,
  type GrantableType,
  type ResourceRef,
} from './matrix.ts';

/**
 * The authorization engine (ADR-0015). Every function takes a transaction
 * opened with `withPrincipal()`, so the database's row-level security and
 * `authz.effective_role()` answer for the same caller. Changes to who has
 * access are checked here, then written with `elevated()` in the same
 * transaction, and announced with an `authz.access.changed` event so previews
 * and realtime sessions can drop access immediately.
 */

export async function effectiveRole(tx: Tx, resource: ResourceRef): Promise<Role | null> {
  const [row] = await tx.execute<{ role: Role | null }>(
    sql`select authz.effective_role(${resource.type}, ${resource.id}::uuid) as role`,
  );
  return row?.role ?? null;
}

export async function can(tx: Tx, action: Action, resource: ResourceRef): Promise<boolean> {
  return roleAllows(await effectiveRole(tx, resource), action);
}

/**
 * Throws unless the caller may perform `action`. Callers with no access get
 * `not_found`, so private resources stay invisible. Returns the effective
 * role, for callers that need it (e.g. to cap what they may grant).
 */
export async function authorize(tx: Tx, action: Action, resource: ResourceRef): Promise<Role> {
  const role = await effectiveRole(tx, resource);
  if (!role) throw notFound();
  if (!roleAllows(role, action))
    throw forbidden(`Your access doesn't allow you to ${action.replace('_', ' ')} this`);
  return role;
}

async function currentPrincipal(tx: Tx): Promise<string> {
  const [row] = await tx.execute<{ id: string | null }>(
    sql`select authz.current_principal() as id`,
  );
  if (!row?.id) throw new Error('authorization engine called outside withPrincipal()');
  return row.id;
}

/** New access, for notifications (CLOUD-48). */
async function announceGranted(
  tx: Tx,
  resource: ResourceRef,
  actorId: string,
  grantee: Grantee,
  role: Role,
  isNew: boolean,
) {
  await elevated(tx, () =>
    publishEvent(
      tx,
      'authz.access.granted@v1',
      {
        resourceType: resource.type,
        resourceId: resource.id,
        principalType: grantee.type,
        principalId: grantee.id,
        role,
        isNew,
      },
      { actorId },
    ),
  );
}

async function announce(tx: Tx, resource: ResourceRef, actorId: string, principalId: string) {
  await elevated(tx, () =>
    publishEvent(
      tx,
      'authz.access.changed@v1',
      { resourceType: resource.type, resourceId: resource.id, principalId },
      { actorId },
    ),
  );
}

/** Records an administrative change in the append-only audit log (ADR-0018). */
async function audit(
  tx: Tx,
  action: string,
  actorId: string,
  resource: { type: string; id: string } | null,
  details: Record<string, unknown>,
) {
  await elevated(tx, () =>
    tx.insert(schema.auditEvents).values({
      action,
      actorUserId: actorId,
      resourceType: resource?.type ?? null,
      resourceId: resource?.id ?? null,
      details,
    }),
  );
}

// ------------------------------------------------------------ resource grants

export interface Grantee {
  type: 'user' | 'group';
  id: string;
}

/**
 * Shares a resource. Requires `share` (editor). Nobody can grant a role
 * stronger than their own, and only owners may grant `owner`. Re-sharing
 * with the same principal updates the existing grant.
 */
export async function grantAccess(
  tx: Tx,
  resource: ResourceRef & { type: GrantableType },
  grantee: Grantee,
  role: Role,
  options: { expiresAt?: Date | null } = {},
) {
  const actor = await currentPrincipal(tx);
  const mine = await authorize(tx, 'share', resource);
  if (roleRank(role) > roleRank(mine)) throw forbidden('You can’t give more access than you have');
  if (role === 'owner' && mine !== 'owner') throw forbidden('Only owners can add owners');
  if (options.expiresAt && options.expiresAt.getTime() <= Date.now())
    throw invalid('Expiry must be in the future');
  await assertSharingAllowed(tx, await resourceSpace(tx, resource), 'shares');

  const grant = await elevated(tx, async () => {
    const table = grantee.type === 'user' ? schema.users : schema.groups;
    const [exists] = await tx.select({ id: table.id }).from(table).where(eq(table.id, grantee.id));
    if (!exists) throw invalid(`No such ${grantee.type}`);

    // Lowering someone's existing access is a "manage" decision, not a share.
    const [existing] = await tx
      .select()
      .from(schema.grants)
      .where(
        and(
          eq(schema.grants.resourceType, resource.type),
          eq(schema.grants.resourceId, resource.id),
          eq(schema.grants.principalId, grantee.id),
        ),
      );
    // An expired grant gives nothing, so re-sharing it is a new share.
    const live =
      existing && (!existing.expiresAt || existing.expiresAt.getTime() > Date.now())
        ? existing
        : undefined;
    if (live && roleRank(live.role) > roleRank(role) && mine !== 'owner') {
      throw forbidden('Only owners can reduce someone’s access');
    }
    // A non-owner re-sharing can only add to existing access. Setting an
    // earlier expiry is a reduction too, and the grant stays the original
    // sharer's: otherwise an editor could re-share to become its grantor and
    // then revoke it (security review M1).
    const expiresAt = options.expiresAt ?? null;
    if (live && mine !== 'owner') {
      const shortens =
        expiresAt !== null &&
        (live.expiresAt === null || expiresAt.getTime() < live.expiresAt.getTime());
      if (shortens) throw forbidden('Only owners can shorten someone’s access');
    }
    const grantedBy = live && mine !== 'owner' ? live.grantedBy : actor;

    const [row] = await tx
      .insert(schema.grants)
      .values({
        resourceType: resource.type,
        resourceId: resource.id,
        principalType: grantee.type,
        principalId: grantee.id,
        role,
        grantedBy,
        expiresAt,
      })
      .onConflictDoUpdate({
        target: [schema.grants.resourceType, schema.grants.resourceId, schema.grants.principalId],
        set: { role, grantedBy, expiresAt },
      })
      .returning();
    await tx.insert(schema.auditEvents).values({
      action: 'share.granted',
      actorUserId: actor,
      resourceType: resource.type,
      resourceId: resource.id,
      details: {
        principalType: grantee.type,
        principalId: grantee.id,
        role,
        expiresAt: options.expiresAt ?? null,
      },
    });
    return {
      row: row!,
      isNew: !existing,
      lowered: live !== undefined && roleRank(role) < roleRank(live.role),
    };
  });
  await announce(tx, resource, actor, grantee.id);
  await announceGranted(tx, resource, actor, grantee, role, grant.isNew);
  // An owner lowering someone's role may take away their right to share.
  if (grant.lowered) {
    await revokeSharesOfLostAccess(tx, await usersOf(tx, grantee.type, grantee.id), {
      actorId: actor,
    });
  }
  return grant.row;
}

/**
 * Removes a grant. Allowed for owners of the resource, for whoever created
 * the grant (while they can still share), and for the grantee themselves
 * ("leave"). Takes effect for the very next query.
 */
export async function revokeGrant(tx: Tx, grantId: string): Promise<void> {
  const actor = await currentPrincipal(tx);
  const grant = await elevated(tx, async () => {
    const [row] = await tx.select().from(schema.grants).where(eq(schema.grants.id, grantId));
    return row;
  });
  if (!grant) throw notFound();
  const resource = { type: grant.resourceType, id: grant.resourceId } as const;

  const isGrantee = grant.principalId === actor;
  if (!isGrantee) {
    const role = await effectiveRole(tx, resource);
    if (!role) throw notFound();
    const ownerOrGrantor =
      roleAllows(role, 'manage_access') || (grant.grantedBy === actor && roleAllows(role, 'share'));
    if (!ownerOrGrantor)
      throw forbidden('Only owners or the person who shared can remove this access');
  }
  await elevated(tx, async () => {
    await tx.delete(schema.grants).where(eq(schema.grants.id, grantId));
    await tx.insert(schema.auditEvents).values({
      action: 'share.revoked',
      actorUserId: actor,
      resourceType: resource.type,
      resourceId: resource.id,
      details: {
        principalType: grant.principalType,
        principalId: grant.principalId,
        role: grant.role,
      },
    });
  });
  await announce(tx, resource, actor, grant.principalId);
  if (grant.principalType !== 'link') {
    await revokeSharesOfLostAccess(tx, await usersOf(tx, grant.principalType, grant.principalId), {
      actorId: actor,
    });
  }
}

// ------------------------------------------------- shares that lost their sharer

/** The users a principal stands for: the user, or a group's members. */
async function usersOf(tx: Tx, type: 'user' | 'group' | 'link', id: string): Promise<string[]> {
  if (type === 'user') return [id];
  if (type === 'link') return [];
  return elevated(tx, async () =>
    (
      await tx
        .select({ userId: schema.groupMembers.userId })
        .from(schema.groupMembers)
        .where(eq(schema.groupMembers.groupId, id))
    ).map((m) => m.userId),
  );
}

/**
 * The role a user has on a resource through their spaces, groups and live
 * grants, worked out as the system for someone other than the caller.
 * Sharing switches (CLOUD-66) are ignored on purpose: a paused share is
 * still the user's, and turning sharing off must not delete anything.
 */
async function roleRankFor(tx: Tx, principals: string[], resource: ResourceRef) {
  const ids = `{${principals.join(',')}}`;
  const [row] = await tx.execute<{ rank: number }>(sql`
    with target as (
      select n.space_id, n.path || n.id as ids from files.nodes n
        where ${resource.type} = 'files.node' and n.id = ${resource.id}::uuid
      union all select a.space_id, array[a.id] from media.albums a
        where ${resource.type} = 'media.album' and a.id = ${resource.id}::uuid
      union all select s.space_id, array[s.id] from media.assets s
        where ${resource.type} = 'media.asset' and s.id = ${resource.id}::uuid
      union all select d.space_id, array[d.id] from documents.documents d
        where ${resource.type} = 'documents.document' and d.id = ${resource.id}::uuid
    )
    select coalesce(greatest(
      (select max(authz.role_rank(m.role)) from authz.space_members m join target t on m.space_id = t.space_id
        where m.principal_id = any (${ids}::uuid[])),
      (select max(authz.role_rank(g.role)) from authz.grants g join target t on g.resource_id = any (t.ids)
        where g.resource_type = ${resource.type} and g.principal_id = any (${ids}::uuid[])
          and (g.expires_at is null or g.expires_at > now()))
    ), 0)::int as rank`);
  return row?.rank ?? 0;
}

/**
 * Shares don't outlive their sharer's access (security review M2). After
 * people lose a role (removed from a space or group, a grant revoked or
 * lowered, the account deleted), every share and public link they made on
 * something they can no longer share is removed, like Nextcloud does with
 * reshares. It cascades: whoever loses access that way has their own shares
 * checked in turn. Shares on things they can still share are kept.
 *
 * Disabled accounts are handled by the database instead: their shares are
 * suspended until the account is enabled again (`authz.grantor_active`).
 *
 * Runs in the caller's transaction, after the change that removed access.
 */
export async function revokeSharesOfLostAccess(
  tx: Tx,
  userIds: Iterable<string>,
  options: { actorId?: string | null } = {},
): Promise<{ grants: number; links: number }> {
  const queue = [...new Set(userIds)];
  const seen = new Set<string>();
  const removed = { grants: 0, links: 0 };
  const announcements: { resource: ResourceRef; principalId: string }[] = [];
  const shareRank = roleRank(ACTIONS.share);

  await elevated(tx, async () => {
    while (queue.length) {
      const userId = queue.shift()!;
      if (seen.has(userId)) continue;
      seen.add(userId);

      const groups = await tx
        .select({ id: schema.groupMembers.groupId })
        .from(schema.groupMembers)
        .where(eq(schema.groupMembers.userId, userId));
      const principals = [userId, ...groups.map((g) => g.id)];
      const ranks = new Map<string, number>();
      const canShare = async (resource: ResourceRef) => {
        const key = `${resource.type}:${resource.id}`;
        let rank = ranks.get(key);
        if (rank === undefined) {
          rank = await roleRankFor(tx, principals, resource);
          ranks.set(key, rank);
        }
        return rank >= shareRank;
      };

      // Shares with people and groups (a link's grant goes with its link, below).
      const made = await tx
        .select()
        .from(schema.grants)
        .where(
          and(eq(schema.grants.grantedBy, userId), sql`${schema.grants.principalType} <> 'link'`),
        );
      for (const g of made) {
        const resource = { type: g.resourceType, id: g.resourceId } as const;
        if (await canShare(resource)) continue;
        await tx.delete(schema.grants).where(eq(schema.grants.id, g.id));
        await tx.insert(schema.auditEvents).values({
          action: 'share.revoked',
          actorUserId: options.actorId ?? null,
          resourceType: resource.type,
          resourceId: resource.id,
          details: {
            principalType: g.principalType,
            principalId: g.principalId,
            role: g.role,
            reason: 'sharer_lost_access',
            grantedBy: userId,
          },
        });
        removed.grants++;
        announcements.push({ resource, principalId: g.principalId });
        // Whoever had this share may have shared onward from it.
        queue.push(...(await usersOf(tx, g.principalType, g.principalId)));
      }

      const links = await tx
        .select()
        .from(schema.links)
        .where(and(eq(schema.links.createdBy, userId), isNull(schema.links.revokedAt)));
      for (const l of links) {
        const resource = { type: l.resourceType, id: l.resourceId } as const;
        if (await canShare(resource)) continue;
        await tx
          .update(schema.links)
          .set({ revokedAt: new Date() })
          .where(eq(schema.links.id, l.id));
        await tx.delete(schema.grants).where(eq(schema.grants.principalId, l.id));
        await tx.insert(schema.auditEvents).values({
          action: 'link.revoked',
          actorUserId: options.actorId ?? null,
          resourceType: resource.type,
          resourceId: resource.id,
          details: { linkId: l.id, reason: 'creator_lost_access', createdBy: userId },
        });
        removed.links++;
        announcements.push({ resource, principalId: l.id });
      }
    }
  });
  for (const a of announcements) {
    await elevated(tx, () =>
      publishEvent(
        tx,
        'authz.access.changed@v1',
        { resourceType: a.resource.type, resourceId: a.resource.id, principalId: a.principalId },
        { actorId: options.actorId ?? null },
      ),
    );
  }
  return removed;
}

export interface AccessEntry {
  source: 'space' | 'grant';
  grantId: string | null;
  principalType: 'user' | 'group' | 'link';
  principalId: string;
  name: string;
  role: Role;
  expiresAt: Date | null;
  grantedBy: string | null;
  /**
   * A share that gives no access right now: the space's sharing rules have
   * paused it (CLOUD-66), or whoever made it has been disabled.
   */
  suspended: boolean;
}

/** Who has access, directly or through the containing space. Requires `list_access`. */
export async function listAccess(
  tx: Tx,
  resource: ResourceRef & { type: GrantableType },
): Promise<AccessEntry[]> {
  await authorize(tx, 'list_access', resource);
  return elevated(tx, async () => {
    const rows = await tx.execute<{
      source: 'space' | 'grant';
      grant_id: string | null;
      principal_type: 'user' | 'group' | 'link';
      principal_id: string;
      name: string | null;
      role: Role;
      expires_at: Date | null;
      granted_by: string | null;
      suspended: boolean;
    }>(sql`
      with target as (
        select space_id, ids from (
          select n.space_id, n.path || n.id as ids from files.nodes n
            where ${resource.type} = 'files.node' and n.id = ${resource.id}::uuid
          union all select a.space_id, array[a.id] from media.albums a
            where ${resource.type} = 'media.album' and a.id = ${resource.id}::uuid
          union all select s.space_id, array[s.id] from media.assets s
            where ${resource.type} = 'media.asset' and s.id = ${resource.id}::uuid
          union all select d.space_id, array[d.id] from documents.documents d
            where ${resource.type} = 'documents.document' and d.id = ${resource.id}::uuid
        ) t
      ),
      entries as (
        select 'space' as source, null::uuid as grant_id, m.principal_type, m.principal_id, m.role,
               null::timestamptz as expires_at, null::uuid as granted_by, false as suspended
          from authz.space_members m join target t on m.space_id = t.space_id
        union all
        select 'grant', g.id, g.principal_type, g.principal_id, g.role, g.expires_at, g.granted_by,
               not (authz.sharing_allows(g.space_id, g.principal_type)
                    and authz.grantor_active(g.granted_by))
          from authz.grants g join target t on g.resource_id = any (t.ids)
          where g.resource_type = ${resource.type} and (g.expires_at is null or g.expires_at > now())
      )
      select e.*, coalesce(u.display_name, gr.name) as name
        from entries e
        left join identity.users u on e.principal_type = 'user' and u.id = e.principal_id
        left join authz.groups gr on e.principal_type = 'group' and gr.id = e.principal_id
        order by authz.role_rank(e.role) desc, name`);
    return rows.map((r) => ({
      source: r.source,
      grantId: r.grant_id,
      principalType: r.principal_type,
      principalId: r.principal_id,
      name: r.name ?? '(unknown)',
      role: r.role,
      expiresAt: r.expires_at,
      grantedBy: r.granted_by,
      suspended: r.suspended,
    }));
  });
}

// ---------------------------------------------------------------- team spaces

/**
 * Space names follow the same rules as file names (they name a folder in
 * readable storage pools), and are at most 100 characters.
 */
export function validateSpaceName(name: string): string {
  const trimmed = name.normalize('NFC').trim();
  if (!trimmed || trimmed.length > 100) throw invalid('Space names must be 1–100 characters');
  if (isUnsafeName(trimmed))
    throw invalid(
      'Space names can’t contain slashes, control characters or invisible formatting characters',
    );
  return trimmed;
}

/** Any signed-in user may create a team space; they become its owner. */
export async function createTeamSpace(tx: Tx, name: string): Promise<string> {
  const actor = await currentPrincipal(tx);
  const trimmed = validateSpaceName(name);
  return elevated(tx, async () => {
    const [space] = await tx
      .insert(schema.spaces)
      .values({ kind: 'team', name: trimmed })
      .returning({ id: schema.spaces.id });
    await tx
      .insert(schema.spaceMembers)
      .values({ spaceId: space!.id, principalType: 'user', principalId: actor, role: 'owner' });
    await audit(
      tx,
      'space.created',
      actor,
      { type: 'authz.space', id: space!.id },
      { name: trimmed },
    );
    return space!.id;
  });
}

/**
 * Checks the caller may manage a team space: its owners, or any
 * administrator (who manages spaces without needing to be a member; every
 * change is audited).
 */
async function teamSpace(tx: Tx, spaceId: string) {
  const space = { type: 'authz.space', id: spaceId } as const;
  const actor = await currentPrincipal(tx);
  if (!(await isAdmin(tx, actor))) await authorize(tx, 'manage_members', space);
  const [row] = await elevated(tx, () =>
    tx.select().from(schema.spaces).where(eq(schema.spaces.id, spaceId)),
  );
  if (!row) throw notFound();
  // Personal spaces stay single-member: people share personal content with grants.
  if (row.kind !== 'team') throw invalid('Only team spaces have members');
  return { ...space, name: row.name };
}

/** Adds or changes a team-space member. Owners only. */
export async function setSpaceMember(tx: Tx, spaceId: string, member: Grantee, role: Role) {
  const actor = await currentPrincipal(tx);
  const space = await teamSpace(tx, spaceId);
  const change = await elevated(tx, async () => {
    const table = member.type === 'user' ? schema.users : schema.groups;
    const [exists] = await tx.select({ id: table.id }).from(table).where(eq(table.id, member.id));
    if (!exists) throw invalid(`No such ${member.type}`);
    if (role !== 'owner') await assertAnotherOwnerRemains(tx, spaceId, member.id);
    const [existing] = await tx
      .select({ role: schema.spaceMembers.role })
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, spaceId),
          eq(schema.spaceMembers.principalId, member.id),
        ),
      );
    await tx
      .insert(schema.spaceMembers)
      .values({ spaceId, principalType: member.type, principalId: member.id, role })
      .onConflictDoUpdate({
        target: [schema.spaceMembers.spaceId, schema.spaceMembers.principalId],
        set: { role },
      });
    return { isNew: !existing, lowered: !!existing && roleRank(role) < roleRank(existing.role) };
  });
  await audit(tx, 'space.member.set', actor, space, {
    principalType: member.type,
    principalId: member.id,
    role,
  });
  await announce(tx, space, actor, member.id);
  await announceGranted(tx, space, actor, member, role, change.isNew);
  if (change.lowered) {
    await revokeSharesOfLostAccess(tx, await usersOf(tx, member.type, member.id), {
      actorId: actor,
    });
  }
}

/** Removes a member. Owners may remove anyone; anyone may leave. The last owner can't. */
export async function removeSpaceMember(tx: Tx, spaceId: string, principalId: string) {
  const actor = await currentPrincipal(tx);
  const space = { type: 'authz.space', id: spaceId } as const;
  if (principalId === actor) {
    if (!(await effectiveRole(tx, space))) throw notFound();
  } else {
    await teamSpace(tx, spaceId);
  }
  const member = await elevated(tx, async () => {
    await assertAnotherOwnerRemains(tx, spaceId, principalId);
    const removed = await tx
      .delete(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, spaceId),
          eq(schema.spaceMembers.principalId, principalId),
        ),
      )
      .returning();
    if (removed.length === 0) throw notFound();
    return removed[0]!;
  });
  await audit(
    tx,
    principalId === actor ? 'space.member.left' : 'space.member.removed',
    actor,
    space,
    {
      principalId,
    },
  );
  await announce(tx, space, actor, principalId);
  await revokeSharesOfLostAccess(tx, await usersOf(tx, member.principalType, principalId), {
    actorId: actor,
  });
}

/** Renames a team space. Owners and administrators. */
export async function renameSpace(tx: Tx, spaceId: string, name: string) {
  const actor = await currentPrincipal(tx);
  const trimmed = validateSpaceName(name);
  const space = await teamSpace(tx, spaceId);
  await elevated(tx, () =>
    tx.update(schema.spaces).set({ name: trimmed }).where(eq(schema.spaces.id, spaceId)),
  );
  await audit(tx, 'space.renamed', actor, space, { from: space.name, to: trimmed });
}

/**
 * Deletes a team space with everything in it (files, folders, links and
 * shares). Stored content is reclaimed by garbage collection. Owners and
 * administrators. Personal spaces go only with their user.
 */
export async function deleteTeamSpace(tx: Tx, spaceId: string) {
  const actor = await currentPrincipal(tx);
  const space = await teamSpace(tx, spaceId);
  const members = await elevated(tx, async () => {
    const [{ files = 0 } = {}] = await tx.execute<{ files: number }>(sql`
      select count(*)::int as files from files.nodes where space_id = ${spaceId}::uuid and kind = 'file'`);
    const rows = await tx
      .select({ principalId: schema.spaceMembers.principalId })
      .from(schema.spaceMembers)
      .where(eq(schema.spaceMembers.spaceId, spaceId));
    // Grants point at resources without a foreign key; remove the ones inside this space.
    await tx.execute(sql`
      delete from authz.grants g
      using files.nodes n
      where g.resource_type = 'files.node' and g.resource_id = n.id and n.space_id = ${spaceId}::uuid`);
    await tx.delete(schema.spaces).where(eq(schema.spaces.id, spaceId));
    await audit(tx, 'space.deleted', actor, space, { name: space.name, files });
    return rows;
  });
  for (const m of members) await announce(tx, space, actor, m.principalId);
}

export type SpaceMember = {
  principalType: 'user' | 'group';
  principalId: string;
  name: string;
  detail: string | null;
  role: Role;
};

/** A space's members with names. Anyone in the space can see them; so can administrators. */
export async function listSpaceMembers(tx: Tx, spaceId: string): Promise<SpaceMember[]> {
  const actor = await currentPrincipal(tx);
  const space = { type: 'authz.space', id: spaceId } as const;
  if (!(await isAdmin(tx, actor)) && !(await effectiveRole(tx, space))) throw notFound();
  return elevated(tx, async () => {
    const rows = await tx.execute<SpaceMember>(sql`
      select m.principal_type as "principalType", m.principal_id as "principalId", m.role,
        coalesce(u.display_name, g.name, '(removed)') as name,
        coalesce(u.email, g.description) as detail
      from authz.space_members m
      left join identity.users u on m.principal_type = 'user' and u.id = m.principal_id
      left join authz.groups g on m.principal_type = 'group' and g.id = m.principal_id
      where m.space_id = ${spaceId}::uuid
      order by case m.role when 'owner' then 0 when 'editor' then 1 when 'commenter' then 2 else 3 end,
        lower(coalesce(u.display_name, g.name))`);
    return [...rows];
  });
}

async function assertAnotherOwnerRemains(tx: Tx, spaceId: string, leaving: string) {
  const [row] = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from authz.space_members
    where space_id = ${spaceId}::uuid and role = 'owner' and principal_id <> ${leaving}::uuid`);
  if ((row?.n ?? 0) === 0) throw invalid('A team space needs at least one other owner first');
}

// --------------------------------------------------------------------- groups

async function isAdmin(tx: Tx, userId: string) {
  return elevated(tx, async () => {
    const [u] = await tx
      .select({ isAdmin: schema.users.isAdmin })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    return u?.isAdmin ?? false;
  });
}

/** Administrators create groups. */
export async function createGroup(tx: Tx, name: string, description?: string) {
  const actor = await currentPrincipal(tx);
  if (!(await isAdmin(tx, actor))) throw forbidden('Only administrators can create groups');
  return elevated(tx, async () => {
    const [dup] = await tx
      .select({ id: schema.groups.id })
      .from(schema.groups)
      .where(sql`lower(${schema.groups.name}) = lower(${name.trim()})`);
    if (dup) throw invalid('A group with that name already exists');
    const [g] = await tx
      .insert(schema.groups)
      .values({ name: name.trim(), description: description ?? null })
      .returning();
    await audit(tx, 'group.created', actor, { type: 'authz.group', id: g!.id }, { name: g!.name });
    return g!;
  });
}

async function assertCanManageGroup(tx: Tx, actor: string, groupId: string) {
  if (await isAdmin(tx, actor)) return;
  const manager = await elevated(tx, async () => {
    const [m] = await tx
      .select()
      .from(schema.groupMembers)
      .where(and(eq(schema.groupMembers.groupId, groupId), eq(schema.groupMembers.userId, actor)));
    return m?.role === 'manager';
  });
  if (!manager) throw forbidden('Only administrators and group managers can change membership');
}

/**
 * Adds or updates a group member. Group membership changes what people can
 * reach through every space and grant the group has, so it's announced too.
 */
export async function setGroupMember(
  tx: Tx,
  groupId: string,
  userId: string,
  role: 'member' | 'manager' = 'member',
) {
  const actor = await currentPrincipal(tx);
  await assertCanManageGroup(tx, actor, groupId);
  await elevated(tx, async () => {
    const [u] = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    if (!u) throw invalid('No such user');
    await tx
      .insert(schema.groupMembers)
      .values({ groupId, userId, role })
      .onConflictDoUpdate({
        target: [schema.groupMembers.groupId, schema.groupMembers.userId],
        set: { role },
      });
  });
  await audit(
    tx,
    'group.member.set',
    actor,
    { type: 'authz.group', id: groupId },
    { userId, role },
  );
  await announceGroup(tx, actor, groupId, userId);
}

export async function removeGroupMember(tx: Tx, groupId: string, userId: string) {
  const actor = await currentPrincipal(tx);
  if (userId !== actor) await assertCanManageGroup(tx, actor, groupId);
  const removed = await elevated(tx, () =>
    tx
      .delete(schema.groupMembers)
      .where(and(eq(schema.groupMembers.groupId, groupId), eq(schema.groupMembers.userId, userId)))
      .returning(),
  );
  if (removed.length === 0) throw notFound();
  await audit(
    tx,
    userId === actor ? 'group.member.left' : 'group.member.removed',
    actor,
    { type: 'authz.group', id: groupId },
    { userId },
  );
  await announceGroup(tx, actor, groupId, userId);
  await revokeSharesOfLostAccess(tx, [userId], { actorId: actor });
}

async function assertAdmin(tx: Tx, actor: string) {
  if (!(await isAdmin(tx, actor))) throw forbidden('Administrators only');
}

/** Renames or re-describes a group. Administrators. */
export async function updateGroup(
  tx: Tx,
  groupId: string,
  changes: { name?: string; description?: string | null },
) {
  const actor = await currentPrincipal(tx);
  await assertAdmin(tx, actor);
  const name = changes.name?.trim();
  if (name !== undefined && (!name || name.length > 100))
    throw invalid('Group names must be 1–100 characters');
  return elevated(tx, async () => {
    if (name) {
      const [dup] = await tx
        .select({ id: schema.groups.id })
        .from(schema.groups)
        .where(
          and(
            sql`lower(${schema.groups.name}) = lower(${name})`,
            sql`${schema.groups.id} <> ${groupId}::uuid`,
          ),
        );
      if (dup) throw invalid('A group with that name already exists');
    }
    const [g] = await tx
      .update(schema.groups)
      .set({
        ...(name && { name }),
        ...(changes.description !== undefined && { description: changes.description }),
      })
      .where(eq(schema.groups.id, groupId))
      .returning();
    if (!g) throw notFound();
    await audit(tx, 'group.updated', actor, { type: 'authz.group', id: groupId }, { ...changes });
    return g;
  });
}

/**
 * Deletes a group. Access it gave (space memberships and shares) goes with
 * it. Refused while it is the only owner of a team space. Administrators.
 */
export async function deleteGroup(tx: Tx, groupId: string) {
  const actor = await currentPrincipal(tx);
  await assertAdmin(tx, actor);
  const members = await elevated(tx, async () => {
    const [g] = await tx.select().from(schema.groups).where(eq(schema.groups.id, groupId));
    if (!g) throw notFound();
    const orphaned = await tx.execute<{ name: string }>(sql`
      select s.name from authz.space_members m join authz.spaces s on s.id = m.space_id
      where m.principal_id = ${groupId}::uuid and m.role = 'owner'
        and not exists (select 1 from authz.space_members o
          where o.space_id = m.space_id and o.role = 'owner' and o.principal_id <> ${groupId}::uuid)`);
    if (orphaned.length) {
      throw invalid(
        `This group is the only owner of ${orphaned.map((o) => `“${o.name}”`).join(', ')}. Add another owner first.`,
      );
    }
    const users = await tx
      .select({ userId: schema.groupMembers.userId })
      .from(schema.groupMembers)
      .where(eq(schema.groupMembers.groupId, groupId));
    await tx.delete(schema.spaceMembers).where(eq(schema.spaceMembers.principalId, groupId));
    await tx.delete(schema.grants).where(eq(schema.grants.principalId, groupId));
    await tx.delete(schema.groups).where(eq(schema.groups.id, groupId));
    await audit(tx, 'group.deleted', actor, { type: 'authz.group', id: groupId }, { name: g.name });
    return users;
  });
  for (const m of members) await announceGroup(tx, actor, groupId, m.userId);
  await revokeSharesOfLostAccess(
    tx,
    members.map((m) => m.userId),
    { actorId: actor },
  );
}

export interface GroupMember {
  userId: string;
  displayName: string;
  email: string;
  role: 'member' | 'manager';
}

/** A group's members. Administrators and the group's own members can see them. */
export async function listGroupMembers(tx: Tx, groupId: string): Promise<GroupMember[]> {
  const actor = await currentPrincipal(tx);
  return elevated(tx, async () => {
    const rows = await tx
      .select({
        userId: schema.groupMembers.userId,
        displayName: schema.users.displayName,
        email: schema.users.email,
        role: schema.groupMembers.role,
      })
      .from(schema.groupMembers)
      .innerJoin(schema.users, eq(schema.users.id, schema.groupMembers.userId))
      .where(eq(schema.groupMembers.groupId, groupId))
      .orderBy(sql`lower(${schema.users.displayName})`);
    if (!rows.some((r) => r.userId === actor) && !(await isAdmin(tx, actor))) throw notFound();
    return rows;
  });
}

async function announceGroup(tx: Tx, actorId: string, groupId: string, userId: string) {
  await elevated(tx, () =>
    publishEvent(tx, 'authz.group.membership.changed@v1', { groupId, userId }, { actorId }),
  );
}

// ------------------------------------------------------------ sharing rules

/** `links`: public links. `shares`: shares with people and groups (CLOUD-66). */
export type SharingKind = 'links' | 'shares';

export interface SharingSwitch {
  /** What administrators allow for this kind of space. */
  installation: boolean;
  /** The space's own switch. Personal spaces have none, so it's always on. */
  space: boolean;
  /** Both: whether this kind of sharing works in the space right now. */
  allowed: boolean;
}

export interface SpaceSharing {
  personal: boolean;
  links: SharingSwitch;
  shares: SharingSwitch;
}

/** The sharing rules that apply in a space (ADR-0046). Readable by anyone who can name it. */
export async function spaceSharing(tx: Tx, spaceId: string): Promise<SpaceSharing> {
  const [row] = await elevated(tx, () =>
    tx.execute<{
      personal: boolean;
      links: boolean;
      shares: boolean;
      personal_links: boolean;
      personal_shares: boolean;
      team_links: boolean;
      team_shares: boolean;
    }>(sql`
      select ss.personal, ss.links, ss.shares,
        i.personal_links, i.personal_shares, i.team_links, i.team_shares
      from authz.space_sharing ss cross join admin.instance i
      where ss.space_id = ${spaceId}::uuid`),
  );
  if (!row) throw notFound();
  const one = (installation: boolean, space: boolean): SharingSwitch => ({
    installation,
    space,
    allowed: installation && space,
  });
  return row.personal
    ? {
        personal: true,
        links: one(row.personal_links, true),
        shares: one(row.personal_shares, true),
      }
    : {
        personal: false,
        links: one(row.team_links, row.links),
        shares: one(row.team_shares, row.shares),
      };
}

const WHAT: Record<SharingKind, string> = {
  links: 'Public links are',
  shares: 'Sharing with people and groups is',
};

/** Why a kind of sharing doesn't work in a space, or null if it does. */
export function sharingBlockedReason(rules: SpaceSharing, kind: SharingKind): string | null {
  const s = rules[kind];
  if (s.allowed) return null;
  if (rules.personal) return `${WHAT[kind]} turned off for personal files on this installation.`;
  if (!s.installation) return `${WHAT[kind]} turned off for team spaces on this installation.`;
  return `${WHAT[kind]} turned off in this space. Its owners can turn it on in space settings.`;
}

/** Throws unless `kind` sharing is allowed in the space right now. */
export async function assertSharingAllowed(tx: Tx, spaceId: string, kind: SharingKind) {
  const reason = sharingBlockedReason(await spaceSharing(tx, spaceId), kind);
  if (reason) throw forbidden(reason);
}

/** The space a grantable resource lives in. */
export async function resourceSpace(tx: Tx, resource: ResourceRef): Promise<string> {
  const [row] = await elevated(tx, () =>
    tx.execute<{ id: string | null }>(
      sql`select authz.resource_space(${resource.type}, ${resource.id}::uuid) as id`,
    ),
  );
  if (!row?.id) throw notFound();
  return row.id;
}

/**
 * Turns a team space's own sharing switches on or off. Owners and
 * administrators. Nobody can turn on what administrators have turned off for
 * team spaces. While a switch is off, existing shares or links in the space
 * are suspended, and they come back when it's turned on again.
 */
export async function setSpaceSharing(
  tx: Tx,
  spaceId: string,
  change: { links?: boolean | undefined; shares?: boolean | undefined },
): Promise<SpaceSharing> {
  const actor = await currentPrincipal(tx);
  const space = await teamSpace(tx, spaceId);
  const before = await spaceSharing(tx, spaceId);
  for (const kind of ['links', 'shares'] as const) {
    if (change[kind] && !before[kind].installation)
      throw forbidden(`${WHAT[kind]} turned off for team spaces on this installation.`);
  }
  const set: Partial<Record<SharingKind, boolean>> = {};
  if (change.links !== undefined) set.links = change.links;
  if (change.shares !== undefined) set.shares = change.shares;
  if (Object.keys(set).length) {
    await elevated(tx, () =>
      tx
        .update(schema.spaceSharing)
        .set({ ...set, updatedAt: new Date() })
        .where(eq(schema.spaceSharing.spaceId, spaceId)),
    );
    await audit(tx, 'space.sharing.updated', actor, space, { name: space.name, ...set });
  }
  return spaceSharing(tx, spaceId);
}
