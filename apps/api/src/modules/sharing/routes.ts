import {
  authorize,
  resourceSpace,
  sharingBlockedReason,
  spaceSharing,
  type SharingKind,
} from '@keepbox/authz';
import { schema, withPrincipal, withSystem, type Database, LINK_SCOPES } from '@keepbox/db';
import {
  zipStream,
  type FilesService,
  type ListedNode,
  type ShareLink,
  type ShareLinks,
  type StoragePools,
} from '@keepbox/files';
import { sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requestMeta, requireAuth } from '../../auth.ts';
import { closeUnreadBody, HttpError } from '../../http-error.ts';
import {
  disposition,
  openRange,
  parseRange,
  sandbox,
  fileContent,
  sendContent,
} from '../files/serve.ts';

const LinkSchema = z
  .object({
    id: z.uuid(),
    /** The shared item: a file or folder, or (resourceType media.album) an album. */
    nodeId: z.uuid(),
    resourceType: z.enum(['files.node', 'media.album']),
    scope: z.enum(LINK_SCOPES),
    label: z.string().nullable(),
    hasPassword: z.boolean(),
    expiresAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    accessCount: z.number(),
    lastAccessedAt: z.iso.datetime().nullable(),
  })
  .meta({ id: 'ShareLink' });

const linkDto = (l: ShareLink) => ({
  id: l.id,
  nodeId: l.resourceId,
  resourceType: l.resourceType,
  scope: l.scope,
  label: l.label,
  hasPassword: l.passwordHash !== null,
  expiresAt: l.expiresAt?.toISOString() ?? null,
  createdAt: l.createdAt.toISOString(),
  accessCount: l.accessCount,
  lastAccessedAt: l.lastAccessedAt?.toISOString() ?? null,
});

const PublicItemSchema = z.object({
  id: z.uuid(),
  parentId: z.uuid().nullable(),
  kind: z.enum(['folder', 'file']),
  name: z.string(),
  size: z.number().nullable(),
  mimeType: z.string().nullable(),
  updatedAt: z.iso.datetime(),
  modifiedAt: z.iso.datetime(),
});

const publicItem = (n: ListedNode) => ({
  id: n.id,
  parentId: n.parentId,
  kind: n.kind,
  name: n.name,
  size: n.size,
  mimeType: n.mimeType,
  updatedAt: n.updatedAt.toISOString(),
  modifiedAt: n.modifiedAt.toISOString(),
});

export const SESSION_COOKIE = 'cloud_link_session';
const ids = z
  .string()
  .transform((s) => s.split(',').filter(Boolean))
  .pipe(z.array(z.uuid()).min(1).max(1000));

/** Streams a zip download with a known length. */
async function sendZip(
  reply: FastifyReply,
  pools: StoragePools,
  name: string,
  entries: Parameters<typeof zipStream>[1],
) {
  const zip = zipStream(pools, entries);
  sandbox(reply);
  void reply
    .header('content-type', 'application/zip')
    .header('content-length', await zip.size)
    .header('cache-control', 'private, no-cache')
    .header('content-disposition', disposition('attachment', name));
  return reply.send(zip.body);
}

/**
 * Sharing (CLOUD-21): public links for owners, the public link endpoints for
 * visitors, zip downloads and the sharing audit log.
 */
export function sharingRoutes(
  db: Database,
  files: FilesService,
  links: ShareLinks,
  publicUrl: string,
) {
  return async (instance: FastifyInstance) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const uid = (r: FastifyRequest) => requireAuth(r).user.id;
    const secure = new URL(publicUrl).protocol === 'https:';

    // ---- link management (signed in) -------------------------------------------
    app.get(
      '/sharing/policy',
      {
        ...user,
        schema: {
          tags: ['sharing'],
          summary:
            'Link limits, and (given an item) whether its space allows links and sharing with people',
          querystring: z.object({ nodeId: z.uuid().optional(), albumId: z.uuid().optional() }),
          response: {
            200: z.object({
              linksEnabled: z.boolean(),
              /** Why links can't be made, when `linksEnabled` is false. */
              linksReason: z.string().nullable(),
              sharesEnabled: z.boolean(),
              sharesReason: z.string().nullable(),
              maxDays: z.number(),
              defaultDays: z.number(),
            }),
          },
        },
      },
      async (request) => {
        const q = request.query;
        const resource = q.albumId
          ? ({ type: 'media.album', id: q.albumId } as const)
          : q.nodeId
            ? ({ type: 'files.node', id: q.nodeId } as const)
            : null;
        // The space's rules (CLOUD-66): only for people who can see the item.
        const reasons = resource
          ? await withPrincipal(db, uid(request), async (tx) => {
              await authorize(tx, 'view', resource);
              const rules = await spaceSharing(tx, await resourceSpace(tx, resource));
              const why = (k: SharingKind) => sharingBlockedReason(rules, k);
              return { links: why('links'), shares: why('shares') };
            })
          : { links: null, shares: null };
        const linksReason = links.policy.enabled
          ? reasons.links
          : 'Public links are turned off on this installation.';
        return {
          linksEnabled: linksReason === null,
          linksReason,
          sharesEnabled: reasons.shares === null,
          sharesReason: reasons.shares,
          maxDays: links.policy.maxDays,
          defaultDays: links.policy.maxDays > 0 ? Math.min(30, links.policy.maxDays) : 30,
        };
      },
    );

    // ---- installation rules (administrators, CLOUD-66) ----------------------------
    const admin = { config: { auth: 'admin' as const } };
    const Rules = z.object({
      personal: z.object({ links: z.boolean(), shares: z.boolean() }),
      team: z.object({ links: z.boolean(), shares: z.boolean() }),
    });
    const AdminSharing = Rules.extend({
      /** PUBLIC_LINKS_ENABLED: when false, no links work anywhere, whatever the rules say. */
      linksEnabled: z.boolean(),
      maxDays: z.number(),
    });
    const readRules = async () => {
      const [i] = await withSystem(db, (tx) => tx.select().from(schema.instance));
      if (!i) throw new Error('The installation settings row is missing');
      return {
        personal: { links: i.personalLinks, shares: i.personalShares },
        team: { links: i.teamLinks, shares: i.teamShares },
        linksEnabled: links.policy.enabled,
        maxDays: links.policy.maxDays,
      };
    };
    app.get(
      '/admin/sharing',
      {
        ...admin,
        schema: {
          tags: ['sharing'],
          summary: 'Sharing rules for personal and team spaces',
          response: { 200: AdminSharing },
        },
      },
      readRules,
    );
    app.put(
      '/admin/sharing',
      {
        ...admin,
        schema: {
          tags: ['sharing'],
          summary:
            'Set the sharing rules. Turning one off pauses existing shares or links until it is on again.',
          body: Rules,
          response: { 200: AdminSharing },
        },
      },
      async (request) => {
        const b = request.body;
        await withSystem(db, async (tx) => {
          await tx.update(schema.instance).set({
            personalLinks: b.personal.links,
            personalShares: b.personal.shares,
            teamLinks: b.team.links,
            teamShares: b.team.shares,
          });
          await tx.insert(schema.auditEvents).values({
            action: 'sharing.settings.updated',
            actorUserId: uid(request),
            resourceType: 'admin.instance',
            resourceId: null,
            details: b,
          });
        });
        return readRules();
      },
    );

    app.get(
      '/sharing/links',
      {
        ...user,
        schema: {
          tags: ['sharing'],
          querystring: z.union([z.object({ nodeId: z.uuid() }), z.object({ albumId: z.uuid() })]),
          response: { 200: z.array(LinkSchema) },
        },
      },
      async (request) => {
        const q = request.query;
        const list =
          'albumId' in q
            ? await links.list(uid(request), q.albumId, 'media.album')
            : await links.list(uid(request), q.nodeId);
        return list.map(linkDto);
      },
    );

    app.post(
      '/sharing/links',
      {
        ...user,
        schema: {
          tags: ['sharing'],
          summary: 'Create a public link (the URL is only returned now)',
          body: z.object({
            nodeId: z.uuid().optional(),
            /** Share a Photos album instead (view links only). */
            albumId: z.uuid().optional(),
            scope: z.enum(LINK_SCOPES).default('view'),
            expiresAt: z.iso.datetime().nullable().optional(),
            password: z.string().min(8).max(256).nullable().optional(),
            label: z.string().max(100).nullable().optional(),
          }),
          response: { 201: z.object({ link: LinkSchema, url: z.string() }) },
        },
      },
      async (request, reply) => {
        const b = request.body;
        if (!b.nodeId === !b.albumId) {
          throw Object.assign(new Error('Give either nodeId or albumId'), { statusCode: 400 });
        }
        const { link, token } = await links.create(
          uid(request),
          {
            ...(b.albumId ? { albumId: b.albumId } : { nodeId: b.nodeId! }),
            scope: b.scope,
            expiresAt: b.expiresAt ? new Date(b.expiresAt) : null,
            password: b.password ?? null,
            label: b.label ?? null,
          },
          requestMeta(request),
        );
        return reply
          .code(201)
          .send({ link: linkDto(link), url: new URL(`/s/${token}`, publicUrl).toString() });
      },
    );

    app.delete(
      '/sharing/links/:id',
      { ...user, schema: { tags: ['sharing'], params: z.object({ id: z.uuid() }) } },
      async (request, reply) => {
        await links.revoke(uid(request), request.params.id, requestMeta(request));
        return reply.code(204).send();
      },
    );

    app.get(
      '/files/archive',
      {
        ...user,
        schema: {
          tags: ['files'],
          summary: 'Download files and folders as a zip',
          querystring: z.object({ ids }),
        },
      },
      async (request, reply) => {
        const { name, entries } = await files.archiveEntries(uid(request), request.query.ids);
        return sendZip(reply, files.pools, name, entries);
      },
    );

    const CATEGORY_PREFIX = {
      sharing: ['share.', 'link.', 'sharing.'],
      people: ['user.'],
      groups: ['group.'],
      spaces: ['space.'],
      storage: ['storage.'],
      email: ['mail.'],
    } as const;

    app.get(
      '/admin/audit',
      {
        config: { auth: 'admin' },
        schema: {
          tags: ['admin'],
          summary: 'The activity log: sharing, people, groups, spaces, storage and email changes',
          querystring: z.object({
            limit: z.coerce.number().int().min(1).max(500).default(100),
            resourceId: z.uuid().optional(),
            category: z
              .enum(['sharing', 'people', 'groups', 'spaces', 'storage', 'email'])
              .optional(),
            actor: z.uuid().optional(),
            /** Cursor: only events strictly older than this one. */
            before: z.iso.datetime().optional(),
          }),
          response: {
            200: z.array(
              z.object({
                id: z.string(),
                at: z.iso.datetime(),
                action: z.string(),
                actor: z
                  .object({ type: z.enum(['user', 'link']), id: z.uuid(), name: z.string() })
                  .nullable(),
                resourceType: z.string().nullable(),
                resourceId: z.string().nullable(),
                resourceName: z.string().nullable(),
                subjectName: z.string().nullable(),
                details: z.record(z.string(), z.unknown()),
                ip: z.string().nullable(),
              }),
            ),
          },
        },
      },
      (request) =>
        withSystem(db, async (tx) => {
          const q = request.query;
          const prefixes = q.category ? CATEGORY_PREFIX[q.category] : null;
          const rows = await tx.execute<{
            id: string;
            at: string;
            action: string;
            actor_user_id: string | null;
            actor_link_id: string | null;
            actor_name: string | null;
            resource_type: string | null;
            resource_id: string | null;
            resource_name: string | null;
            subject_name: string | null;
            details: Record<string, unknown> | null;
            ip: string | null;
          }>(sql`
            select e.id::text, e.at, e.action, e.actor_user_id, e.actor_link_id, e.resource_type,
              e.resource_id::text, e.details, e.ip,
              coalesce(u.display_name, case when e.actor_link_id is not null then 'Public link' end) as actor_name,
              -- Live names first; for things since deleted, the name recorded at the time.
              coalesce(n.name, s.name, g.name, ru.display_name, e.details->>'displayName',
                e.details->>'name', e.details->>'email', e.details->>'pool') as resource_name,
              -- Who a membership or sharing change was about.
              coalesce(su.display_name, sg.name) as subject_name
            from audit.events e
            left join identity.users u on u.id = e.actor_user_id
            left join files.nodes n on e.resource_type = 'files.node' and n.id = e.resource_id
            left join authz.spaces s on e.resource_type = 'authz.space' and s.id = e.resource_id
            left join authz.groups g on e.resource_type = 'authz.group' and g.id = e.resource_id
            left join identity.users ru on e.resource_type = 'identity.user' and ru.id = e.resource_id
            left join identity.users su on su.id::text = coalesce(e.details->>'userId', e.details->>'principalId')
            left join authz.groups sg on sg.id::text = e.details->>'principalId'
            where ${q.resourceId ? sql`e.resource_id = ${q.resourceId}::uuid` : sql`true`}
              and ${q.actor ? sql`e.actor_user_id = ${q.actor}::uuid` : sql`true`}
              and ${q.before ? sql`e.at < ${q.before}::timestamptz` : sql`true`}
              and ${
                prefixes
                  ? sql`(${sql.join(
                      prefixes.map((p) => sql`e.action like ${`${p}%`}`),
                      sql` or `,
                    )})`
                  : sql`true`
              }
            order by e.at desc, e.id desc
            limit ${q.limit}`);
          return rows.map((r) => ({
            id: r.id,
            at: new Date(r.at).toISOString(),
            action: r.action,
            actor: r.actor_user_id
              ? { type: 'user' as const, id: r.actor_user_id, name: r.actor_name ?? 'Deleted user' }
              : r.actor_link_id
                ? { type: 'link' as const, id: r.actor_link_id, name: 'Public link' }
                : null,
            resourceType: r.resource_type,
            resourceId: r.resource_id,
            resourceName: r.resource_name,
            subjectName: r.subject_name,
            details: r.details ?? {},
            ip: r.ip,
          }));
        }),
    );

    // ---- public link endpoints (anyone with the link) ------------------------------
    const pub = {
      config: { auth: 'public' as const, rateLimit: { max: 120, timeWindow: '1 minute' } },
    };
    const tokenParam = z.object({ token: z.string().min(20).max(100) });
    const session = (request: FastifyRequest) =>
      (request.headers['x-link-session'] as string | undefined) ?? request.cookies[SESSION_COOKIE];
    const visitor = (request: FastifyRequest<{ Params: { token: string } }>) =>
      links.access(request.params.token, session(request));

    app.get(
      '/public/links/:token',
      {
        ...pub,
        schema: {
          tags: ['public'],
          params: tokenParam,
          response: {
            200: z.object({
              name: z.string(),
              kind: z.enum(['folder', 'file', 'album']),
              scope: z.enum(LINK_SCOPES),
              requiresPassword: z.boolean(),
              expiresAt: z.iso.datetime().nullable(),
              size: z.number().nullable(),
              mimeType: z.string().nullable(),
            }),
          },
        },
      },
      async (request) => {
        const info = await links.info(request.params.token);
        return { ...info, expiresAt: info.expiresAt?.toISOString() ?? null };
      },
    );

    app.post(
      '/public/links/:token/open',
      {
        config: {
          auth: 'public',
          // Password guessing is limited per link and address, so one office
          // behind a single IP can still open several different links.
          rateLimit: {
            max: 20,
            timeWindow: '1 minute',
            keyGenerator: (r: FastifyRequest) =>
              `link-open:${r.ip}:${(r.params as { token: string }).token}`,
          },
        },
        schema: {
          tags: ['public'],
          summary: 'Open a link (with its password, if it has one)',
          params: tokenParam,
          body: z.object({ password: z.string().max(256).optional() }).default({}),
          response: { 200: z.object({ session: z.string(), expiresAt: z.iso.datetime() }) },
        },
      },
      async (request, reply) => {
        const { session: token, expiresAt } = await links.open(
          request.params.token,
          request.body.password,
          requestMeta(request),
        );
        // Scoped to this one link's API path, so it can't be sent anywhere else.
        void reply.setCookie(SESSION_COOKIE, token, {
          httpOnly: true,
          secure,
          sameSite: 'lax',
          path: `/api/v1/public/links/${request.params.token}`,
          expires: expiresAt,
        });
        return { session: token, expiresAt: expiresAt.toISOString() };
      },
    );

    app.get(
      '/public/links/:token/items',
      {
        ...pub,
        schema: {
          tags: ['public'],
          params: tokenParam,
          querystring: z.object({ folder: z.uuid().optional() }),
          response: { 200: z.array(PublicItemSchema) },
        },
      },
      async (request) => {
        const link = await visitor(request);
        return (await links.listItems(link, request.query.folder ?? null)).map(publicItem);
      },
    );

    app.get(
      '/public/links/:token/folders/:id',
      {
        ...pub,
        schema: {
          tags: ['public'],
          params: tokenParam.extend({ id: z.uuid() }),
          response: {
            200: z.object({
              name: z.string(),
              ancestors: z.array(z.object({ id: z.uuid(), name: z.string() })),
            }),
          },
        },
      },
      async (request) => {
        const link = await visitor(request);
        const { node, ancestors } = await links.folder(link, request.params.id);
        return { name: node.name, ancestors };
      },
    );

    app.get(
      '/public/links/:token/content/:id',
      {
        ...pub,
        schema: {
          tags: ['public'],
          params: tokenParam.extend({ id: z.uuid() }),
          querystring: z.object({ inline: z.stringbool().optional() }),
        },
      },
      async (request, reply) => {
        const link = await visitor(request);
        const range = parseRange(request.headers.range);
        const opened = await openRange(() =>
          links.openContent(link, request.params.id, {
            ...(range && { range }),
            ...requestMeta(request),
          }),
        );
        return sendContent(reply, fileContent(opened), {
          inline: request.query.inline === true,
          range,
        });
      },
    );

    app.get(
      '/public/links/:token/archive',
      {
        ...pub,
        schema: {
          tags: ['public'],
          summary: 'Download the shared folder (or a selection) as a zip',
          params: tokenParam,
          querystring: z.object({ ids: ids.optional() }),
        },
      },
      async (request, reply) => {
        const link = await visitor(request);
        if (link.scope === 'upload')
          throw Object.assign(new Error('Not Found'), { statusCode: 404 });
        const { name, entries } = await files.archiveEntries(
          { linkId: link.id },
          request.query.ids ?? [link.resourceId],
        );
        await withSystem(db, (tx) =>
          tx.insert(schema.auditEvents).values({
            action: 'link.downloaded',
            actorLinkId: link.id,
            resourceType: 'files.node',
            resourceId: link.resourceId,
            details: { archive: true, files: entries.length },
            ip: requestMeta(request).ip,
          }),
        );
        return sendZip(reply, files.pools, name, entries);
      },
    );

    await app.register((scope: FastifyInstance) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', (_request, _payload, done) => done(null));
      scope.addHook('onError', closeUnreadBody);
      scope.withTypeProvider<ZodTypeProvider>().put(
        '/public/links/:token/upload',
        {
          config: { auth: 'public', rateLimit: { max: 60, timeWindow: '1 minute' } },
          bodyLimit: Number.MAX_SAFE_INTEGER,
          schema: {
            tags: ['public'],
            summary: 'Upload through a file-drop or edit link (raw body)',
            params: tokenParam,
            querystring: z.object({
              folder: z.uuid().optional(),
              name: z.string().min(1).max(255),
            }),
            response: { 201: z.object({ name: z.string(), size: z.number() }) },
          },
        },
        async (request, reply) => {
          const link = await visitor(request);
          const length = request.headers['content-length'];
          // Anonymous uploads must say how big they are, so quota and size
          // limits apply before anything is stored (security review M3).
          if (length === undefined)
            throw new HttpError(411, 'Uploads through a link need a Content-Length');
          const result = await links.upload(
            link,
            {
              parentId: request.query.folder ?? null,
              name: request.query.name,
              body: request.raw,
              ...(request.headers['content-type'] && {
                contentType: request.headers['content-type'].split(';')[0]!.trim(),
              }),
              expectedSize: Number(length),
            },
            requestMeta(request),
          );
          // A file drop renames on a clash; answering with the new name would
          // tell the visitor what's already in the folder (security review L1).
          const name = link.scope === 'upload' ? request.query.name : result.node.name;
          return reply.code(201).send({ name, size: result.version.sizeBytes });
        },
      );
    });
  };
}
