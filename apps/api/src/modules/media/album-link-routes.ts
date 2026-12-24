import { schema, withSystem, type Database } from '@keepbox/db';
import { zipStream, type ShareLinks, type StoragePools } from '@keepbox/files';
import type { Asset, AssetSummary, MediaLibrary } from '@keepbox/media';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requestMeta } from '../../auth.ts';
import { disposition, openRange, parseRange, sandbox, sendContent } from '../files/serve.ts';
import { SESSION_COOKIE } from '../sharing/routes.ts';

const notFound = () => Object.assign(new Error('Not Found'), { statusCode: 404 });

/** What a visitor sees of each item: no library ids, owners or ratings. */
const PublicAssetSchema = z.object({
  id: z.uuid(),
  kind: z.enum(['photo', 'video']),
  mimeType: z.string(),
  name: z.string().nullable(),
  takenAt: z.iso.datetime().nullable(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  durationMs: z.number().nullable(),
  renditions: z.object({
    thumb: z.string().optional(),
    preview: z.string().optional(),
    poster: z.string().optional(),
    video: z.string().optional(),
  }),
});

const publicAsset = (a: AssetSummary) => ({
  id: a.id,
  kind: a.kind,
  mimeType: a.mimeType,
  name: a.title ?? a.originalName,
  takenAt: a.takenAt?.toISOString() ?? null,
  width: a.width,
  height: a.height,
  durationMs: a.durationMs,
  renditions: a.renditions,
});

/** The file name an original downloads as. */
export const originalName = (a: Pick<Asset, 'id' | 'originalName' | 'mimeType'>) =>
  a.originalName ?? `${a.id}.${a.mimeType.split('/')[1] ?? 'bin'}`;

/** Zip entries for library items (originals). */
export const assetEntries = (assets: Asset[]) =>
  assets.map((a) => ({
    path: originalName(a),
    blobKey: a.blobKey,
    storagePool: a.storagePool,
    size: a.sizeBytes,
    mtime: a.takenAt ?? a.createdAt,
  }));

export async function sendZip(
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
 * Public album links (CLOUD-26): `/api/v1/public/links/:token/album…`. The
 * link's grant on the album is the only access the visitor has, so row-level
 * security limits every query to that album and its current items.
 */
export function albumLinkRoutes(
  db: Database,
  links: ShareLinks,
  media: MediaLibrary,
  pools: StoragePools,
) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const pub = {
      config: { auth: 'public' as const, rateLimit: { max: 600, timeWindow: '1 minute' } },
    };
    const tags = ['public'];
    const tokenParam = z.object({ token: z.string().min(20).max(100) });
    const assetParam = tokenParam.extend({ id: z.uuid() });

    /** The album link behind a request (opened, with a valid session). */
    const albumLink = async (request: FastifyRequest<{ Params: { token: string } }>) => {
      const session =
        (request.headers['x-link-session'] as string | undefined) ??
        request.cookies[SESSION_COOKIE];
      const link = await links.access(request.params.token, session);
      if (link.resourceType !== 'media.album') throw notFound();
      return link;
    };
    const audit = (linkId: string, albumId: string, ip: string | null, details: object) =>
      withSystem(db, (tx) =>
        tx.insert(schema.auditEvents).values({
          action: 'link.downloaded',
          actorLinkId: linkId,
          resourceType: 'media.album',
          resourceId: albumId,
          details,
          ip,
        }),
      );

    app.get(
      '/public/links/:token/album',
      {
        ...pub,
        schema: {
          tags,
          summary: 'The shared album and its items',
          params: tokenParam,
          response: {
            200: z.object({
              title: z.string(),
              description: z.string().nullable(),
              items: z.array(PublicAssetSchema),
            }),
          },
        },
      },
      async (request) => {
        const link = await albumLink(request);
        const { album, items } = await media.getAlbum({ linkId: link.id }, link.resourceId);
        return {
          title: album.title,
          description: album.description,
          items: items.map(publicAsset),
        };
      },
    );

    app.get(
      '/public/links/:token/album/:id/rendition/:kind',
      {
        ...pub,
        schema: {
          tags,
          params: assetParam.extend({ kind: z.enum(['thumb', 'preview', 'poster', 'video']) }),
          querystring: z.object({ v: z.string().max(40).optional() }),
        },
      },
      async (request, reply) => {
        const link = await albumLink(request);
        const range = parseRange(request.headers.range);
        const { derivative, stream } = await openRange(() =>
          media.openRendition({ linkId: link.id }, request.params.id, request.params.kind, range),
        );
        return sendContent(
          reply,
          {
            name: `${request.params.id}-${request.params.kind}`,
            mimeType: derivative.mimeType,
            sha256: derivative.sha256,
            stream,
          },
          {
            inline: true,
            range,
            // Private: links can be turned off, so shared caches mustn't keep copies.
            cacheControl: request.query.v ? 'private, max-age=86400' : 'private, no-cache',
          },
        );
      },
    );

    app.get(
      '/public/links/:token/album/:id/original',
      {
        ...pub,
        schema: {
          tags,
          params: assetParam,
          querystring: z.object({ inline: z.stringbool().optional() }),
        },
      },
      async (request, reply) => {
        const link = await albumLink(request);
        const range = parseRange(request.headers.range);
        const { asset, stream } = await openRange(() =>
          media.openOriginal({ linkId: link.id }, request.params.id, range),
        );
        if (!range || range.start === 0) {
          await audit(link.id, link.resourceId, requestMeta(request).ip, {
            assetId: asset.id,
            name: asset.originalName,
          });
        }
        return sendContent(
          reply,
          { name: originalName(asset), mimeType: asset.mimeType, sha256: asset.sha256, stream },
          { inline: request.query.inline === true, range },
        );
      },
    );

    app.get(
      '/public/links/:token/album/archive',
      {
        ...pub,
        schema: { tags, summary: 'Download the whole album (zip)', params: tokenParam },
      },
      async (request, reply) => {
        const link = await albumLink(request);
        const { name, assets } = await media.albumArchive({ linkId: link.id }, link.resourceId);
        await audit(link.id, link.resourceId, requestMeta(request).ip, {
          archive: true,
          files: assets.length,
        });
        return sendZip(reply, pools, name, assetEntries(assets));
      },
    );

    done();
  };
}
