import type { FileNode, FilesService, FileVersion, ListedNode } from '@keepbox/files';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { closeUnreadBody, HttpError } from '../../http-error.ts';
import { openRange, parseRange, fileContent, sendContent } from './serve.ts';

export const NodeSchema = z
  .object({
    id: z.uuid(),
    spaceId: z.uuid(),
    parentId: z.uuid().nullable(),
    kind: z.enum(['folder', 'file']),
    name: z.string(),
    size: z.number().nullable(),
    mimeType: z.string().nullable(),
    /** The current version's SHA-256 (hex), where the response knows it. */
    sha256: z.string().nullable().optional(),
    currentVersionId: z.uuid().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    /** When the file's content last changed: its original time if the uploader gave one. */
    modifiedAt: z.iso.datetime(),
    trashedAt: z.iso.datetime().nullable(),
  })
  .meta({ id: 'FileNode' });

const VersionSchema = z
  .object({
    id: z.uuid(),
    versionNumber: z.number().int(),
    size: z.number(),
    sha256: z.string(),
    mimeType: z.string().nullable(),
    restoredFromId: z.uuid().nullable(),
    createdBy: z.uuid().nullable(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'FileVersion' });

export const nodeDto = (n: FileNode | ListedNode, current?: FileVersion | null) => ({
  id: n.id,
  spaceId: n.spaceId,
  parentId: n.parentId,
  kind: n.kind,
  name: n.name,
  size: 'size' in n ? n.size : (current?.sizeBytes ?? null),
  mimeType: 'mimeType' in n ? n.mimeType : (current?.mimeType ?? null),
  ...('sha256' in n ? { sha256: n.sha256 ?? null } : current && { sha256: current.sha256 }),
  currentVersionId: n.currentVersionId,
  createdAt: n.createdAt.toISOString(),
  updatedAt: n.updatedAt.toISOString(),
  modifiedAt: (
    ('modifiedAt' in n ? n.modifiedAt : (current?.fileModifiedAt ?? null)) ?? n.updatedAt
  ).toISOString(),
  trashedAt: n.trashedAt?.toISOString() ?? null,
});

const versionDto = (v: FileVersion) => ({
  id: v.id,
  versionNumber: v.versionNumber,
  size: v.sizeBytes,
  sha256: v.sha256,
  mimeType: v.mimeType,
  restoredFromId: v.restoredFromId,
  createdBy: v.createdBy,
  createdAt: v.createdAt.toISOString(),
});

const ROOT = 'root';

/**
 * File API (CLOUD-20). Content is streamed both ways. Every response that
 * carries user content is sandboxed, so an uploaded HTML or SVG file can never
 * run as part of this site.
 */
export function filesRoutes(files: FilesService) {
  return async (instance: FastifyInstance) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const tags = ['files'];
    const uid = (r: Parameters<typeof requireAuth>[0]) => requireAuth(r).user.id;

    app.get(
      '/files',
      {
        ...user,
        schema: {
          tags,
          summary: 'List a folder (or a space root)',
          querystring: z.object({
            spaceId: z.uuid(),
            parentId: z.uuid().or(z.literal(ROOT)).default(ROOT),
          }),
          response: { 200: z.array(NodeSchema) },
        },
      },
      async (request) => {
        const { spaceId, parentId } = request.query;
        const rows = await files.list(uid(request), {
          spaceId,
          parentId: parentId === ROOT ? null : parentId,
        });
        return rows.map((n) => nodeDto(n));
      },
    );

    app.get(
      '/files/search',
      {
        ...user,
        schema: {
          tags,
          summary: 'Find files and folders by name, anywhere you can see them',
          querystring: z.object({
            q: z.string().trim().min(1).max(200),
            spaceId: z.uuid().optional(),
            kind: z.enum(['file', 'folder']).optional(),
            limit: z.coerce.number().int().min(1).max(200).default(50),
          }),
          response: { 200: z.array(NodeSchema) },
        },
      },
      async (request) => {
        const { q, spaceId, kind, limit } = request.query;
        return (await files.search(uid(request), q, { spaceId, kind, limit })).map((n) =>
          nodeDto(n),
        );
      },
    );

    app.get(
      '/files/shared',
      {
        ...user,
        schema: { tags, summary: 'Items shared with you', response: { 200: z.array(NodeSchema) } },
      },
      async (request) => (await files.sharedWithMe(uid(request))).map((n) => nodeDto(n)),
    );

    app.get(
      '/files/trash',
      {
        ...user,
        schema: {
          tags,
          querystring: z.object({ spaceId: z.uuid() }),
          response: { 200: z.array(NodeSchema) },
        },
      },
      async (request) =>
        (await files.listTrash(uid(request), request.query.spaceId)).map((n) => nodeDto(n)),
    );

    // A folder's contents by its id alone, for scripts that poll one folder.
    app.get(
      '/folders/:id/children',
      {
        ...user,
        schema: {
          tags,
          summary: 'List a folder by id (files carry size and sha256)',
          params: z.object({ id: z.uuid() }),
          response: {
            200: z.array(
              z.object({
                id: z.uuid(),
                name: z.string(),
                kind: z.enum(['folder', 'file']),
                size: z.number().nullable(),
                mimeType: z.string().nullable(),
                sha256: z.string().nullable(),
                updatedAt: z.iso.datetime(),
                modifiedAt: z.iso.datetime(),
              }),
            ),
          },
        },
      },
      async (request) => {
        const { node } = await files.get(uid(request), request.params.id);
        if (node.kind !== 'folder') throw new HttpError(400, 'Not a folder');
        const rows = await files.list(uid(request), { spaceId: node.spaceId, parentId: node.id });
        return rows.map((n) => ({
          id: n.id,
          name: n.name,
          kind: n.kind,
          size: n.size,
          mimeType: n.mimeType,
          sha256: n.sha256 ?? null,
          updatedAt: n.updatedAt.toISOString(),
          modifiedAt: n.modifiedAt.toISOString(),
        }));
      },
    );

    app.get(
      '/files/:id',
      {
        ...user,
        schema: {
          tags,
          params: z.object({ id: z.uuid() }),
          response: {
            200: z.object({
              node: NodeSchema,
              ancestors: z.array(z.object({ id: z.uuid(), name: z.string() })),
            }),
          },
        },
      },
      async (request) => {
        const { node, ancestors, current } = await files.get(uid(request), request.params.id);
        return { node: nodeDto(node, current), ancestors };
      },
    );

    app.post(
      '/files/folders',
      {
        ...user,
        schema: {
          tags,
          body: z.object({
            spaceId: z.uuid(),
            parentId: z.uuid().nullable().default(null),
            name: z.string(),
          }),
          response: { 201: NodeSchema },
        },
      },
      async (request, reply) => {
        const { spaceId, parentId, name } = request.body;
        const folder = await files.createFolder(uid(request), { spaceId, parentId }, name);
        return reply.code(201).send(nodeDto(folder));
      },
    );

    app.patch(
      '/files/:id',
      {
        ...user,
        schema: {
          tags,
          summary: 'Rename and/or move',
          params: z.object({ id: z.uuid() }),
          body: z.object({ name: z.string().optional(), parentId: z.uuid().nullable().optional() }),
          response: { 200: NodeSchema },
        },
      },
      async (request) => {
        const userId = uid(request);
        let node: FileNode | undefined;
        if (request.body.parentId !== undefined)
          node = await files.move(userId, request.params.id, request.body.parentId);
        if (request.body.name !== undefined)
          node = await files.rename(userId, request.params.id, request.body.name);
        if (!node) node = (await files.get(userId, request.params.id)).node;
        return nodeDto(node);
      },
    );

    app.post(
      '/files/:id/trash',
      { ...user, schema: { tags, params: z.object({ id: z.uuid() }) } },
      async (request, reply) => {
        await files.trash(uid(request), request.params.id);
        return reply.code(204).send();
      },
    );

    app.post(
      '/files/:id/restore',
      {
        ...user,
        schema: { tags, params: z.object({ id: z.uuid() }), response: { 200: NodeSchema } },
      },
      async (request) => nodeDto(await files.restore(uid(request), request.params.id)),
    );

    app.delete(
      '/files/:id',
      {
        ...user,
        schema: {
          tags,
          summary: 'Delete permanently (from the trash; owners only)',
          params: z.object({ id: z.uuid() }),
        },
      },
      async (request, reply) => {
        await files.deletePermanently(uid(request), request.params.id);
        return reply.code(204).send();
      },
    );

    app.get(
      '/files/:id/versions',
      {
        ...user,
        schema: {
          tags,
          params: z.object({ id: z.uuid() }),
          response: { 200: z.array(VersionSchema) },
        },
      },
      async (request) => (await files.versions(uid(request), request.params.id)).map(versionDto),
    );

    app.post(
      '/files/:id/versions/:versionId/restore',
      {
        ...user,
        schema: {
          tags,
          summary: 'Make an earlier version current (adds a new version; nothing is lost)',
          params: z.object({ id: z.uuid(), versionId: z.uuid() }),
          response: { 201: VersionSchema },
        },
      },
      async (request, reply) => {
        const v = await files.restoreVersion(
          uid(request),
          request.params.id,
          request.params.versionId,
        );
        return reply.code(201).send(versionDto(v));
      },
    );

    app.get(
      '/files/:id/content',
      {
        ...user,
        schema: {
          tags,
          summary: 'Download (supports Range)',
          params: z.object({ id: z.uuid() }),
          querystring: z.object({
            version: z.uuid().optional(),
            inline: z.stringbool().optional(),
          }),
        },
      },
      async (request, reply) => {
        const range = parseRange(request.headers.range);
        const opened = await openRange(() =>
          files.openContent(uid(request), request.params.id, {
            ...(request.query.version && { versionId: request.query.version }),
            ...(range && { range }),
          }),
        );
        return sendContent(reply, fileContent(opened), {
          inline: request.query.inline === true,
          range,
        });
      },
    );

    // Uploads take the raw request body as a stream, so this route gets its own
    // scope with no body parsers (a JSON file must not be parsed as JSON).
    await app.register((scope: FastifyInstance) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', (_request, _payload, done) => done(null));
      scope.addHook('onError', closeUnreadBody);
      scope.withTypeProvider<ZodTypeProvider>().put(
        '/files/content',
        {
          ...user,
          bodyLimit: Number.MAX_SAFE_INTEGER,
          schema: {
            tags,
            summary: 'Upload a file, or a new version of an existing one (raw body)',
            querystring: z.object({
              spaceId: z.uuid(),
              parentId: z.uuid().or(z.literal(ROOT)).default(ROOT),
              name: z.string().min(1).max(255),
              onConflict: z.enum(['version', 'rename', 'fail']).default('version'),
              /** The file's modified time where it came from, ms since the epoch (kept as "Modified"). */
              modifiedAt: z.coerce.number().int().positive().optional(),
            }),
            headers: z
              .object({
                'x-content-sha256': z
                  .string()
                  .regex(/^[0-9a-fA-F]{64}$/)
                  .optional(),
              })
              .loose(),
            response: {
              201: z.object({ node: NodeSchema, version: VersionSchema, created: z.boolean() }),
            },
          },
        },
        async (request, reply) => {
          const q = request.query;
          const length = request.headers['content-length'];
          const result = await files.upload(uid(request), {
            spaceId: q.spaceId,
            parentId: q.parentId === ROOT ? null : q.parentId,
            name: q.name,
            body: request.raw,
            onConflict: q.onConflict,
            ...(request.headers['content-type'] && {
              contentType: request.headers['content-type'].split(';')[0]!.trim(),
            }),
            ...(request.headers['x-content-sha256'] && {
              expectedSha256: request.headers['x-content-sha256'],
            }),
            ...(length !== undefined && { expectedSize: Number(length) }),
            ...(q.modifiedAt && { fileModifiedAt: new Date(q.modifiedAt) }),
          });
          return reply.code(201).send({
            node: nodeDto(result.node, result.version),
            version: versionDto(result.version),
            created: result.created,
          });
        },
      );
    });
  };
}
