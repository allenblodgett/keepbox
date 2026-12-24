import type { SyncFeed, SyncNode } from '@keepbox/files';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { nodeDto, NodeSchema } from './routes.ts';

const SyncNodeSchema = NodeSchema.extend({
  /** The current content's SHA-256 (hex); null for folders. */
  sha256: z.string().nullable(),
}).meta({ id: 'SyncNode' });

const syncNodeDto = (n: SyncNode) => ({ ...nodeDto(n), sha256: n.sha256 });

const scope = {
  spaceId: z.uuid(),
  /** A folder inside the space: sync only what's under it. */
  rootId: z.uuid().optional(),
};

/**
 * The sync feed for desktop clients (ADR-0042): list a space or folder once,
 * then ask for changes since the cursor (after a realtime hint, or now and then).
 */
export function syncRoutes(feed: SyncFeed) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const user = { config: { auth: 'user' as const } };
    const tags = ['files'];

    app.get(
      '/files/sync/tree',
      {
        ...user,
        schema: {
          tags,
          summary: 'Everything in a space or folder, a page at a time, with the cursor to follow',
          querystring: z.object({
            ...scope,
            after: z.uuid().optional(),
            limit: z.coerce.number().int().min(1).max(5000).default(1000),
          }),
          response: {
            200: z.object({
              items: z.array(SyncNodeSchema),
              /** Pass as `after` for the next page; null on the last one. */
              next: z.uuid().nullable(),
              /** Where to read changes from once listed (take the first page's). */
              cursor: z.string(),
            }),
          },
        },
      },
      async (request) => {
        const { spaceId, rootId, after, limit } = request.query;
        const page = await feed.tree(
          requireAuth(request).user.id,
          { spaceId, rootId },
          { after, limit },
        );
        return { ...page, items: page.items.map(syncNodeDto) };
      },
    );

    app.get(
      '/files/sync/changes',
      {
        ...user,
        schema: {
          tags,
          summary: 'What changed in a space or folder since a cursor',
          description:
            'Each item is a node in its current state, or `{ id, deleted: true }` (deleted, trashed, moved out, or no longer visible). When `more` is true, ask again at once. 410 means the cursor is older than the 30-day journal: list the tree again.',
          querystring: z.object({
            ...scope,
            cursor: z.string().max(64),
            limit: z.coerce.number().int().min(1).max(5000).default(1000),
          }),
          response: {
            200: z.object({
              items: z.array(
                z.union([
                  z.object({ node: SyncNodeSchema }),
                  z.object({ id: z.uuid(), deleted: z.literal(true) }),
                ]),
              ),
              cursor: z.string(),
              more: z.boolean(),
            }),
          },
        },
      },
      async (request) => {
        const { spaceId, rootId, cursor, limit } = request.query;
        const page = await feed.changes(requireAuth(request).user.id, { spaceId, rootId }, cursor, {
          limit,
        });
        return {
          ...page,
          items: page.items.map((c) => ('node' in c ? { node: syncNodeDto(c.node) } : c)),
        };
      },
    );
    done();
  };
}
