import { schema, type Tx } from '@keepbox/db';
import { spaceUsage } from '@keepbox/files';
import { defineHandler } from '@keepbox/queue';
import { and, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { notify, usersWithAccess } from './notify.ts';

/** What a notification needs to say about the thing it's about. */
interface ResourceInfo {
  name: string;
  spaceId: string;
  /** Who made it: told about new comments on it. */
  creatorId: string | null;
  kind: string;
}

async function resourceInfo(tx: Tx, type: string, id: string): Promise<ResourceInfo | null> {
  switch (type) {
    case 'files.node': {
      const [n] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, id));
      if (!n || n.trashedAt) return null;
      return { name: n.name, spaceId: n.spaceId, creatorId: n.createdBy, kind: n.kind };
    }
    case 'media.album': {
      const [a] = await tx.select().from(schema.albums).where(eq(schema.albums.id, id));
      return a
        ? { name: a.title, spaceId: a.spaceId, creatorId: a.createdBy, kind: 'album' }
        : null;
    }
    case 'media.asset': {
      const [a] = await tx
        .select({
          title: schema.assets.title,
          originalName: schema.assets.originalName,
          kind: schema.assets.kind,
          spaceId: schema.assets.spaceId,
          owner: schema.spaces.ownerUserId,
          trashedAt: schema.assets.trashedAt,
        })
        .from(schema.assets)
        .innerJoin(schema.spaces, eq(schema.spaces.id, schema.assets.spaceId))
        .where(eq(schema.assets.id, id));
      if (!a || a.trashedAt) return null;
      return {
        name: a.title ?? a.originalName ?? (a.kind === 'video' ? 'a video' : 'a photo'),
        spaceId: a.spaceId,
        creatorId: a.owner,
        kind: a.kind,
      };
    }
    case 'pages.page': {
      const [p] = await tx.select().from(schema.pages).where(eq(schema.pages.id, id));
      if (!p || p.trashedAt) return null;
      return { name: p.title, spaceId: p.spaceId, creatorId: p.createdBy, kind: 'page' };
    }
    case 'authz.space': {
      const [s] = await tx.select().from(schema.spaces).where(eq(schema.spaces.id, id));
      return s ? { name: s.name, spaceId: s.id, creatorId: null, kind: 'space' } : null;
    }
    default:
      return null;
  }
}

const MENTION = /@\{([0-9a-f-]{36})\}/gi;

/** A short, readable excerpt: mentions shown as names, whitespace folded. */
async function excerpt(tx: Tx, body: string): Promise<string> {
  const ids = [...new Set([...body.matchAll(MENTION)].map((m) => m[1]!.toLowerCase()))];
  const people = ids.length
    ? await tx
        .select({ id: schema.users.id, name: schema.users.displayName })
        .from(schema.users)
        .where(inArray(schema.users.id, ids))
    : [];
  const names = new Map(people.map((p) => [p.id, p.name]));
  const text = body
    .replace(MENTION, (_t, id: string) => `@${names.get(id.toLowerCase()) ?? 'someone'}`)
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/** Users behind a principal: the user, or a group's members. */
async function usersOf(tx: Tx, type: 'user' | 'group', id: string): Promise<string[]> {
  if (type === 'user') return [id];
  const rows = await tx
    .select({ id: schema.groupMembers.userId })
    .from(schema.groupMembers)
    .where(eq(schema.groupMembers.groupId, id));
  return rows.map((r) => r.id);
}

const QUOTA_CHECK_INTERVAL_MS = 5 * 60_000;
const QUOTA_REPEAT_DAYS = 7;

/**
 * Turns domain events into notifications (CLOUD-48), on the `notifications`
 * queue. Every recipient is re-checked against current access, so nobody
 * hears about something they can no longer see.
 */
export function notificationHandlers(deps: { defaultQuotaBytes: number }) {
  /** Spaces whose quota was checked recently (per worker process; uploads come in bursts). */
  const quotaChecked = new Map<string, number>();

  async function checkQuota(tx: Tx, spaceId: string) {
    const last = quotaChecked.get(spaceId) ?? 0;
    if (Date.now() - last < QUOTA_CHECK_INTERVAL_MS) return;
    quotaChecked.set(spaceId, Date.now());
    const usage = await spaceUsage(tx, spaceId, deps.defaultQuotaBytes);
    if (!usage.quota) return;
    const percent = Math.floor((usage.used / usage.quota) * 100);
    if (percent < 90) return;
    const full = usage.used >= usage.quota;
    const groupKey = `quota:${spaceId}:${full ? 'full' : 'high'}`;
    const [space] = await tx.select().from(schema.spaces).where(eq(schema.spaces.id, spaceId));
    if (!space) return;
    let owners: string[];
    if (space.ownerUserId) owners = [space.ownerUserId];
    else {
      const members = await tx
        .select()
        .from(schema.spaceMembers)
        .where(
          and(eq(schema.spaceMembers.spaceId, spaceId), eq(schema.spaceMembers.role, 'owner')),
        );
      owners = (
        await Promise.all(members.map((m) => usersOf(tx, m.principalType, m.principalId)))
      ).flat();
    }
    for (const userId of new Set(owners)) {
      // Once a week at most for each level, read or not.
      const [recent] = await tx
        .select({ id: schema.notifications.id })
        .from(schema.notifications)
        .where(
          and(
            eq(schema.notifications.userId, userId),
            eq(schema.notifications.groupKey, groupKey),
            gt(
              schema.notifications.createdAt,
              sql`now() - make_interval(days => ${QUOTA_REPEAT_DAYS})`,
            ),
          ),
        )
        .limit(1);
      if (recent) continue;
      await notify(tx, {
        userId,
        type: 'quota.warning',
        resource: { type: 'authz.space', id: spaceId },
        data: {
          spaceId,
          spaceName: space.name,
          personal: space.kind === 'personal',
          used: usage.used,
          quota: usage.quota,
          percent: Math.min(percent, 100),
          full,
        },
        groupKey,
      });
    }
  }

  return [
    defineHandler({
      name: 'notifications.comment',
      event: 'comments.comment.posted@v1',
      async handle({ tx, event }) {
        const p = event.payload;
        const [comment] = await tx
          .select()
          .from(schema.comments)
          .where(eq(schema.comments.id, p.commentId));
        if (!comment) return; // deleted meanwhile
        const info = await resourceInfo(tx, p.resourceType, p.resourceId);
        if (!info) return;
        const access = await usersWithAccess(tx, p.resourceType, p.resourceId);
        const resource = { type: p.resourceType, id: p.resourceId };
        const data = { name: info.name, kind: info.kind, excerpt: await excerpt(tx, comment.body) };

        const mentioned = new Set(p.mentions.filter((id) => id !== p.authorId && access.has(id)));
        for (const userId of mentioned) {
          await notify(tx, {
            userId,
            type: 'comment.mention',
            actorId: p.authorId,
            resource,
            data: { ...data, commentId: p.commentId },
          });
        }
        if (p.edited) return;

        // Everyone else in the conversation, and whoever made the item.
        const earlier = await tx
          .selectDistinct({ id: schema.comments.authorId })
          .from(schema.comments)
          .where(
            and(
              eq(schema.comments.resourceType, p.resourceType),
              eq(schema.comments.resourceId, p.resourceId),
              ne(schema.comments.id, p.commentId),
            ),
          );
        const involved = new Set(
          [info.creatorId, ...earlier.map((e) => e.id)].filter((id): id is string => !!id),
        );
        for (const userId of involved) {
          if (userId === p.authorId || mentioned.has(userId) || !access.has(userId)) continue;
          await notify(tx, {
            userId,
            type: 'comment.reply',
            actorId: p.authorId,
            resource,
            data: { ...data, commentId: p.commentId },
            groupKey: `comments:${p.resourceType}:${p.resourceId}`,
          });
        }
      },
    }),

    defineHandler({
      name: 'notifications.shared',
      event: 'authz.access.granted@v1',
      async handle({ tx, event }) {
        const p = event.payload;
        if (!p.isNew) return;
        const info = await resourceInfo(tx, p.resourceType, p.resourceId);
        if (!info) return;
        let group: string | null = null;
        if (p.principalType === 'group') {
          const [g] = await tx
            .select()
            .from(schema.groups)
            .where(eq(schema.groups.id, p.principalId));
          group = g?.name ?? null;
        }
        const access = await usersWithAccess(tx, p.resourceType, p.resourceId);
        for (const userId of await usersOf(tx, p.principalType, p.principalId)) {
          if (userId === event.actorId || !access.has(userId)) continue;
          await notify(tx, {
            userId,
            type: 'share.received',
            actorId: event.actorId,
            resource: { type: p.resourceType, id: p.resourceId },
            data: { name: info.name, kind: info.kind, role: p.role, ...(group && { group }) },
          });
        }
      },
    }),

    defineHandler({
      name: 'notifications.link-upload',
      event: 'sharing.link.uploaded@v1',
      async handle({ tx, event }) {
        const p = event.payload;
        const folder = await resourceInfo(tx, 'files.node', p.folderId);
        if (!folder) return;
        if (!(await usersWithAccess(tx, 'files.node', p.folderId)).has(p.createdBy)) return;
        await notify(tx, {
          userId: p.createdBy,
          type: 'link.upload',
          resource: { type: 'files.node', id: p.nodeId },
          data: { folderId: p.folderId, folderName: folder.name, fileName: p.name },
          groupKey: `link-upload:${p.linkId}`,
        });
      },
    }),

    defineHandler({
      name: 'notifications.quota.files',
      event: 'files.version.created@v1',
      async handle({ tx, event }) {
        await checkQuota(tx, event.payload.spaceId);
      },
    }),

    defineHandler({
      name: 'notifications.quota.media',
      event: 'media.asset.created@v1',
      async handle({ tx, event }) {
        await checkQuota(tx, event.payload.spaceId);
      },
    }),

    defineHandler({
      name: 'notifications.office',
      event: 'admin.office.health@v1',
      async handle({ tx, event }) {
        const admins = await tx
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(and(eq(schema.users.isAdmin, true), eq(schema.users.status, 'active')));
        for (const { id } of admins) {
          await notify(tx, {
            userId: id,
            type: 'admin.alert',
            data: { kind: 'office', ok: event.payload.ok, message: event.payload.message },
          });
        }
      },
    }),
  ];
}
