import type { StoragePools } from '@keepbox/files';
import type { AssetSummary, MediaLibrary } from '@keepbox/media';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { closeUnreadBody } from '../../http-error.ts';
import { openRange, parseRange, sendContent } from '../files/serve.ts';
import { sendZip } from './album-link-routes.ts';

const AssetSummarySchema = z
  .object({
    id: z.uuid(),
    spaceId: z.uuid(),
    kind: z.enum(['photo', 'video']),
    mimeType: z.string(),
    originalName: z.string().nullable(),
    title: z.string().nullable(),
    takenAt: z.iso.datetime().nullable(),
    sortAt: z.iso.datetime(),
    width: z.number().nullable(),
    height: z.number().nullable(),
    durationMs: z.number().nullable(),
    rating: z.number(),
    favorite: z.boolean(),
    archived: z.boolean(),
    /** Renditions that exist, as short content hashes (use as `?v=` cache keys). */
    renditions: z.object({
      thumb: z.string().optional(),
      preview: z.string().optional(),
      poster: z.string().optional(),
      video: z.string().optional(),
    }),
  })
  .meta({ id: 'MediaAsset' });

const summaryDto = (a: AssetSummary) => ({
  ...a,
  takenAt: a.takenAt?.toISOString() ?? null,
  sortAt: a.sortAt.toISOString(),
});

const AlbumSchema = z
  .object({
    id: z.uuid(),
    spaceId: z.uuid(),
    title: z.string(),
    description: z.string().nullable(),
    collectionId: z.uuid().nullable(),
    coverAssetId: z.uuid().nullable(),
    count: z.number(),
    firstAt: z.iso.datetime().nullable(),
    lastAt: z.iso.datetime().nullable(),
    updatedAt: z.iso.datetime(),
    /** Someone else's album, shared with you. */
    sharedWithMe: z.boolean().optional(),
    /** Shared with people outside the library, or by a link. */
    sharedOut: z.boolean().optional(),
  })
  .meta({ id: 'MediaAlbum' });

const CollectionSchema = z
  .object({
    id: z.uuid(),
    spaceId: z.uuid(),
    title: z.string(),
    description: z.string().nullable(),
  })
  .meta({ id: 'MediaCollection' });

const Ids = z.object({ ids: z.array(z.uuid()).min(1).max(1000) });
const Page = z.object({ items: z.array(AssetSummarySchema), nextCursor: z.string().nullable() });

const TimelineQuery = z.object({
  spaceId: z.uuid().optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  kind: z.enum(['photo', 'video']).optional(),
  favorites: z.stringbool().optional(),
  archived: z.stringbool().optional(),
  trashed: z.stringbool().optional(),
  tagId: z.uuid().optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  q: z.string().trim().max(200).optional(),
  place: z.string().trim().max(200).optional(),
  personId: z.uuid().optional(),
  order: z.enum(['newest', 'oldest']).optional(),
});

const toQuery = (q: z.infer<typeof TimelineQuery>) => ({
  ...q,
  from: q.from ? new Date(q.from) : undefined,
  to: q.to ? new Date(q.to) : undefined,
});

/** The photo and video library (CLOUD-4): `/api/v1/media/…`. */
export function mediaRoutes(library: MediaLibrary, pools: StoragePools) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const tags = ['media'];
    const uid = (r: FastifyRequest) => requireAuth(r).user.id;
    const idParam = z.object({ id: z.uuid() });

    app.get(
      '/media/albums/:id/archive',
      {
        ...user,
        schema: {
          tags,
          summary: 'Download an album: originals and (unless sidecars=false) XMP sidecars',
          params: idParam,
          querystring: z.object({ sidecars: z.stringbool().optional() }),
        },
      },
      async (request, reply) => {
        const { name, entries } = await library.exportEntries(
          uid(request),
          { albumId: request.params.id },
          { sidecars: request.query.sidecars !== false },
        );
        return sendZip(reply, pools, name, entries);
      },
    );

    app.get(
      '/media/libraries/:id/export',
      {
        ...user,
        schema: {
          tags,
          summary: 'Export a whole library: originals by year and month, sidecars, albums.json',
          params: idParam,
          querystring: z.object({ sidecars: z.stringbool().optional() }),
        },
      },
      async (request, reply) => {
        const { name, entries } = await library.exportEntries(
          uid(request),
          { spaceId: request.params.id },
          { sidecars: request.query.sidecars !== false },
        );
        return sendZip(reply, pools, name, entries);
      },
    );

    app.get(
      '/media/duplicates',
      {
        ...user,
        schema: {
          tags,
          summary: 'Near-duplicate groups in a library, best version first',
          querystring: z.object({ spaceId: z.uuid() }),
          response: {
            200: z.object({
              canEdit: z.boolean(),
              pending: z.number(),
              groups: z.array(z.array(AssetSummarySchema.extend({ sizeBytes: z.number() }))),
            }),
          },
        },
      },
      async (request) => {
        const r = await library.duplicates(uid(request), request.query.spaceId);
        return {
          ...r,
          groups: r.groups.map((g) => g.map((a) => ({ ...summaryDto(a), sizeBytes: a.sizeBytes }))),
        };
      },
    );

    app.post(
      '/media/duplicates/not',
      {
        ...user,
        schema: {
          tags,
          summary: '"These aren\'t duplicates" (never grouped again)',
          body: z.object({ ids: z.array(z.uuid()).min(2).max(50) }),
        },
      },
      async (request, reply) => {
        await library.markNotDuplicates(uid(request), request.body.ids);
        return reply.code(204).send();
      },
    );

    app.post(
      '/media/duplicates/scan',
      {
        ...user,
        schema: {
          tags,
          summary: 'Fingerprint older items so they can be checked too',
          body: z.object({ spaceId: z.uuid() }),
        },
      },
      async (request, reply) => {
        await library.scanFingerprints(uid(request), request.body.spaceId);
        return reply.code(202).send();
      },
    );

    const AlbumResults = z.array(
      z.object({ id: z.uuid(), title: z.string(), created: z.boolean(), added: z.number() }),
    );

    app.post(
      '/media/import/files',
      {
        ...user,
        schema: {
          tags,
          summary: 'Add files and folders from Files to a library (nothing is copied)',
          body: z.object({
            spaceId: z.uuid(),
            nodeIds: z.array(z.uuid()).min(1).max(1000),
            albumPerFolder: z.boolean().default(false),
          }),
          response: {
            200: z.object({
              added: z.number(),
              alreadyThere: z.number(),
              sidecars: z.number(),
              skipped: z.number(),
              albums: AlbumResults,
            }),
          },
        },
      },
      (request) => library.importFromFiles(uid(request), request.body),
    );

    app.post(
      '/media/albums/by-title',
      {
        ...user,
        schema: {
          tags,
          summary: 'Put items into albums by title, reusing albums that exist (folder imports)',
          body: z.object({
            spaceId: z.uuid(),
            groups: z
              .array(
                z.object({
                  title: z.string().trim().min(1).max(200),
                  assetIds: z.array(z.uuid()).max(20_000),
                }),
              )
              .max(500),
          }),
          response: { 200: AlbumResults },
        },
      },
      (request) =>
        library.addToAlbumsByTitle(uid(request), request.body.spaceId, request.body.groups),
    );

    // A selection can be long, so it's a form POST (the browser streams the
    // download to disk instead of holding it in memory).
    void app.register((scope: FastifyInstance, _o: unknown, next: () => void) => {
      scope.addContentTypeParser(
        'application/x-www-form-urlencoded',
        { parseAs: 'string', bodyLimit: 2 * 1024 * 1024 },
        (_req, body, parsed) => {
          const form = new URLSearchParams(body as string);
          parsed(null, {
            ids: form.get('ids')?.split(',').filter(Boolean) ?? [],
            sidecars: form.get('sidecars') !== 'false',
          });
        },
      );
      scope.withTypeProvider<ZodTypeProvider>().post(
        '/media/export',
        {
          ...user,
          schema: {
            tags,
            summary: 'Download selected items (zip), with sidecars',
            body: z.object({
              ids: z.array(z.uuid()).min(1).max(50_000),
              sidecars: z.boolean().default(true),
            }),
          },
        },
        async (request, reply) => {
          const { entries } = await library.exportEntries(
            uid(request),
            { assetIds: request.body.ids },
            { sidecars: request.body.sidecars },
          );
          const n = request.body.ids.length;
          return sendZip(reply, pools, `${n} item${n === 1 ? '' : 's'}.zip`, entries);
        },
      );
      next();
    });

    // ---- timeline -----------------------------------------------------------------
    app.get(
      '/media/timeline',
      { ...user, schema: { tags, querystring: TimelineQuery, response: { 200: Page } } },
      async (request) => {
        const page = await library.timeline(uid(request), toQuery(request.query));
        return { items: page.items.map(summaryDto), nextCursor: page.nextCursor };
      },
    );

    app.get(
      '/media/months',
      {
        ...user,
        schema: {
          tags,
          summary: 'Counts per month, for the timeline scrubber',
          querystring: TimelineQuery.omit({ cursor: true, limit: true }),
          response: { 200: z.array(z.object({ month: z.string(), count: z.number() })) },
        },
      },
      (request) => library.months(uid(request), toQuery(request.query)),
    );

    app.get(
      '/media/places',
      {
        ...user,
        schema: {
          tags,
          querystring: z.object({ spaceId: z.uuid().optional() }),
          response: {
            200: z.array(
              z.object({
                city: z.string().nullable(),
                country: z.string().nullable(),
                count: z.number(),
                coverAssetId: z.uuid(),
              }),
            ),
          },
        },
      },
      (request) => library.places(uid(request), request.query.spaceId),
    );

    // ---- assets -------------------------------------------------------------------
    app.get(
      '/media/assets/:id',
      { ...user, schema: { tags, params: idParam } },
      async (request) => {
        const d = await library.get(uid(request), request.params.id);
        const a = d.asset;
        return {
          ...summaryDto({
            id: a.id,
            spaceId: a.spaceId,
            kind: a.kind,
            mimeType: a.mimeType,
            originalName: a.originalName,
            title: a.title,
            takenAt: a.takenAt,
            sortAt: a.sortAt,
            width: a.width,
            height: a.height,
            durationMs: a.durationMs,
            rating: a.rating,
            favorite: d.favorite,
            archived: a.archivedAt !== null,
            renditions: d.renditions,
          }),
          description: a.description,
          sizeBytes: a.sizeBytes,
          takenTz: a.takenTz,
          camera: {
            make: a.cameraMake,
            model: a.cameraModel,
            lens: a.lensModel,
            iso: a.iso,
            fNumber: a.fNumber,
            exposureTime: a.exposureTime,
            focalLength: a.focalLength,
          },
          location:
            a.latitude !== null && a.longitude !== null
              ? {
                  latitude: a.latitude,
                  longitude: a.longitude,
                  altitude: a.altitude,
                  city: a.city,
                  country: a.country,
                }
              : a.city || a.country
                ? {
                    latitude: null,
                    longitude: null,
                    altitude: null,
                    city: a.city,
                    country: a.country,
                  }
                : null,
          colorProfile: a.colorProfile,
          details: a.metadata ?? {},
          metadataStatus: a.metadataExtractedAt
            ? a.metadataError
              ? 'unreadable'
              : 'read'
            : 'pending',
          createdAt: a.createdAt.toISOString(),
          trashedAt: a.trashedAt?.toISOString() ?? null,
          role: d.role,
          tags: d.tags,
          albums: d.albums,
          source: d.source,
        };
      },
    );

    app.patch(
      '/media/assets/:id',
      {
        ...user,
        schema: {
          tags,
          params: idParam,
          body: z.object({
            title: z.string().max(200).nullable().optional(),
            description: z.string().max(5000).nullable().optional(),
            rating: z.number().int().min(0).max(5).optional(),
            archived: z.boolean().optional(),
            takenAt: z.iso.datetime().nullable().optional(),
          }),
        },
      },
      async (request, reply) => {
        const { takenAt, ...rest } = request.body;
        await library.update(uid(request), request.params.id, {
          ...rest,
          ...(takenAt !== undefined && { takenAt: takenAt ? new Date(takenAt) : null }),
        });
        return reply.code(204).send();
      },
    );

    app.put(
      '/media/assets/:id/favorite',
      { ...user, schema: { tags, params: idParam } },
      async (request, reply) => {
        await library.setFavorite(uid(request), request.params.id, true);
        return reply.code(204).send();
      },
    );
    app.delete(
      '/media/assets/:id/favorite',
      { ...user, schema: { tags, params: idParam } },
      async (request, reply) => {
        await library.setFavorite(uid(request), request.params.id, false);
        return reply.code(204).send();
      },
    );

    app.put(
      '/media/assets/:id/tags',
      {
        ...user,
        schema: {
          tags,
          params: idParam,
          body: z.object({ names: z.array(z.string().max(50)).max(50) }),
          response: { 200: z.object({ names: z.array(z.string()) }) },
        },
      },
      async (request) => ({
        names: await library.setTags(uid(request), request.params.id, request.body.names),
      }),
    );

    for (const [path, action] of [
      ['/media/assets/trash', 'trash'],
      ['/media/assets/restore', 'restore'],
      ['/media/assets/delete', 'deletePermanently'],
    ] as const) {
      app.post(
        path,
        {
          ...user,
          schema: { tags, body: Ids, response: { 200: z.object({ count: z.number() }) } },
        },
        async (request) => ({ count: await library[action](uid(request), request.body.ids) }),
      );
    }

    app.get(
      '/media/assets/:id/original',
      {
        ...user,
        schema: {
          tags,
          summary: 'The original file (supports ranges, for video seeking)',
          params: idParam,
          querystring: z.object({ inline: z.stringbool().optional() }),
        },
      },
      async (request, reply) => {
        const range = parseRange(request.headers.range);
        const { asset, stream } = await openRange(() =>
          library.openOriginal(uid(request), request.params.id, range),
        );
        return sendContent(
          reply,
          {
            name: asset.originalName ?? `${asset.id}.${asset.mimeType.split('/')[1] ?? 'bin'}`,
            mimeType: asset.mimeType,
            sha256: asset.sha256,
            stream,
          },
          { inline: request.query.inline === true, range },
        );
      },
    );

    app.get(
      '/media/assets/:id/rendition/:kind',
      {
        ...user,
        schema: {
          tags,
          summary: 'A thumbnail, preview, poster or playable video (ranges supported)',
          params: z.object({ id: z.uuid(), kind: z.enum(['thumb', 'preview', 'poster', 'video']) }),
          querystring: z.object({ v: z.string().max(64).optional() }),
        },
      },
      async (request, reply) => {
        const range = parseRange(request.headers.range);
        const { derivative, originalName, stream } = await openRange(() =>
          library.openRendition(uid(request), request.params.id, request.params.kind, range),
        );
        const base = (originalName ?? request.params.id).replace(/\.[^.]+$/, '');
        const ext = derivative.mimeType === 'video/mp4' ? 'mp4' : 'webp';
        // Renditions are immutable: a new rendering has a new hash, and the UI
        // puts that hash in the URL, so browsers may keep them for a year.
        const pinned = !!request.query.v && derivative.sha256.startsWith(request.query.v);
        return sendContent(
          reply,
          {
            name: `${base}-${request.params.kind}.${ext}`,
            mimeType: derivative.mimeType,
            sha256: derivative.sha256,
            stream,
          },
          {
            inline: true,
            range,
            ...(pinned && { cacheControl: 'private, max-age=31536000, immutable' }),
          },
        );
      },
    );

    app.get(
      '/media/tags',
      {
        ...user,
        schema: {
          tags,
          querystring: z.object({ spaceId: z.uuid() }),
          response: {
            200: z.array(z.object({ id: z.uuid(), name: z.string(), count: z.number() })),
          },
        },
      },
      (request) => library.listTags(uid(request), request.query.spaceId),
    );

    // ---- albums ---------------------------------------------------------------------
    const albumDto = (a: Awaited<ReturnType<MediaLibrary['listAlbums']>>[number]) => ({
      ...a,
      firstAt: a.firstAt?.toISOString() ?? null,
      lastAt: a.lastAt?.toISOString() ?? null,
      updatedAt: a.updatedAt.toISOString(),
    });

    app.get(
      '/media/albums',
      {
        ...user,
        schema: {
          tags,
          querystring: z.object({ spaceId: z.uuid().optional() }),
          response: { 200: z.array(AlbumSchema) },
        },
      },
      async (request) =>
        (await library.listAlbums(uid(request), request.query.spaceId)).map(albumDto),
    );

    app.post(
      '/media/albums',
      {
        ...user,
        schema: {
          tags,
          body: z.object({
            spaceId: z.uuid(),
            title: z.string().trim().min(1).max(200),
            description: z.string().max(5000).nullable().optional(),
            collectionId: z.uuid().nullable().optional(),
            assetIds: z.array(z.uuid()).max(1000).optional(),
          }),
          response: { 201: z.object({ id: z.uuid() }) },
        },
      },
      async (request, reply) => {
        const album = await library.createAlbum(uid(request), request.body);
        return reply.code(201).send({ id: album.id });
      },
    );

    app.get(
      '/media/albums/:id',
      { ...user, schema: { tags, params: idParam } },
      async (request) => {
        const { album, role, items } = await library.getAlbum(uid(request), request.params.id);
        return {
          id: album.id,
          spaceId: album.spaceId,
          title: album.title,
          description: album.description,
          collectionId: album.collectionId,
          coverAssetId: album.coverAssetId ?? items[0]?.id ?? null,
          role,
          items: items.map(summaryDto),
        };
      },
    );

    app.patch(
      '/media/albums/:id',
      {
        ...user,
        schema: {
          tags,
          params: idParam,
          body: z.object({
            title: z.string().trim().min(1).max(200).optional(),
            description: z.string().max(5000).nullable().optional(),
            collectionId: z.uuid().nullable().optional(),
            coverAssetId: z.uuid().nullable().optional(),
          }),
        },
      },
      async (request, reply) => {
        await library.updateAlbum(uid(request), request.params.id, request.body);
        return reply.code(204).send();
      },
    );

    app.delete(
      '/media/albums/:id',
      { ...user, schema: { tags, params: idParam } },
      async (request, reply) => {
        await library.deleteAlbum(uid(request), request.params.id);
        return reply.code(204).send();
      },
    );

    app.post(
      '/media/albums/:id/items',
      {
        ...user,
        schema: {
          tags,
          params: idParam,
          body: Ids,
          response: { 200: z.object({ added: z.number() }) },
        },
      },
      async (request) => ({
        added: await library.addToAlbum(uid(request), request.params.id, request.body.ids),
      }),
    );
    app.post(
      '/media/albums/:id/items/remove',
      {
        ...user,
        schema: {
          tags,
          params: idParam,
          body: Ids,
          response: { 200: z.object({ removed: z.number() }) },
        },
      },
      async (request) => ({
        removed: await library.removeFromAlbum(uid(request), request.params.id, request.body.ids),
      }),
    );
    app.put(
      '/media/albums/:id/order',
      { ...user, schema: { tags, params: idParam, body: Ids } },
      async (request, reply) => {
        await library.reorderAlbum(uid(request), request.params.id, request.body.ids);
        return reply.code(204).send();
      },
    );

    // ---- collections ------------------------------------------------------------------
    const collectionDto = (c: Awaited<ReturnType<MediaLibrary['createCollection']>>) => ({
      id: c.id,
      spaceId: c.spaceId,
      title: c.title,
      description: c.description,
    });

    app.get(
      '/media/collections',
      {
        ...user,
        schema: {
          tags,
          querystring: z.object({ spaceId: z.uuid().optional() }),
          response: { 200: z.array(CollectionSchema) },
        },
      },
      async (request) =>
        (await library.listCollections(uid(request), request.query.spaceId)).map(collectionDto),
    );
    app.post(
      '/media/collections',
      {
        ...user,
        schema: {
          tags,
          body: z.object({
            spaceId: z.uuid(),
            title: z.string().trim().min(1).max(200),
            description: z.string().max(5000).nullable().optional(),
          }),
          response: { 201: CollectionSchema },
        },
      },
      async (request, reply) =>
        reply
          .code(201)
          .send(collectionDto(await library.createCollection(uid(request), request.body))),
    );
    app.patch(
      '/media/collections/:id',
      {
        ...user,
        schema: {
          tags,
          params: idParam,
          body: z.object({
            title: z.string().trim().min(1).max(200).optional(),
            description: z.string().max(5000).nullable().optional(),
          }),
          response: { 200: CollectionSchema },
        },
      },
      async (request) =>
        collectionDto(
          await library.updateCollection(uid(request), request.params.id, request.body),
        ),
    );
    app.delete(
      '/media/collections/:id',
      { ...user, schema: { tags, params: idParam } },
      async (request, reply) => {
        await library.deleteCollection(uid(request), request.params.id);
        return reply.code(204).send();
      },
    );

    // Uploads stream the raw body into storage: their own scope, no body parsers.
    void app.register((scope: FastifyInstance, _opts, next) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', (_request, _payload, ok) => ok(null));
      scope.addHook('onError', closeUnreadBody);
      scope.withTypeProvider<ZodTypeProvider>().put(
        '/media/upload',
        {
          ...user,
          bodyLimit: Number.MAX_SAFE_INTEGER,
          schema: {
            tags,
            summary: 'Upload a photo or video straight into a library (raw body)',
            querystring: z.object({
              spaceId: z.uuid(),
              name: z.string().min(1).max(255),
              /** The file's modified time on the device, ms since the epoch. */
              modified: z.coerce.number().int().positive().optional(),
            }),
            response: {
              201: z.object({
                status: z.enum(['added', 'duplicate', 'sidecar']),
                assetId: z.uuid(),
              }),
            },
          },
        },
        async (request, reply) => {
          const q = request.query;
          const length = request.headers['content-length'];
          const result = await library.importUpload(uid(request), {
            spaceId: q.spaceId,
            name: q.name,
            body: request.raw,
            ...(request.headers['content-type'] && {
              contentType: request.headers['content-type'].split(';')[0]!.trim(),
            }),
            ...(length !== undefined && { expectedSize: Number(length) }),
            ...(q.modified && { fileModifiedAt: new Date(q.modified) }),
          });
          return reply.code(201).send(result);
        },
      );
      next();
    });

    done();
  };
}
