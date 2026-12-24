/**
 * Re-reads photo and video metadata (CLOUD-23), for assets that arrived before
 * extraction existed or after an extraction fix:
 *
 *   node --env-file=../../.env scripts/media-rescan.ts          # never read yet
 *   node --env-file=../../.env scripts/media-rescan.ts --all    # everything
 *   node --env-file=../../.env scripts/media-rescan.ts --previews        # render missing/outdated previews
 *   node --env-file=../../.env scripts/media-rescan.ts --previews --all  # re-render every preview
 *   node --env-file=../../.env scripts/media-rescan.ts --videos  # streamable copies missing or outdated (a new video recipe)
 *
 * It only queues events; the running worker does the work.
 */
import { loadConfig } from '@keepbox/config';
import { createDb, schema, withSystem } from '@keepbox/db';
import { publishEvent } from '@keepbox/queue';
import { eq, isNull } from 'drizzle-orm';

const videos = process.argv.includes('--videos');
const all = process.argv.includes('--all');
const previews = process.argv.includes('--previews') || videos;
const config = loadConfig();
const { db, close } = createDb(config.DATABASE_URL, { max: 1 });
try {
  const n = await withSystem(db, async (tx) => {
    const rows = await tx
      .select({ id: schema.assets.id })
      .from(schema.assets)
      .where(
        videos
          ? eq(schema.assets.kind, 'video')
          : all
            ? undefined
            : isNull(previews ? schema.assets.derivativesAt : schema.assets.metadataExtractedAt),
      );
    for (const { id } of rows) {
      // Without --all, outdated recipes are caught by the job itself (it skips current renditions).
      if (previews)
        await publishEvent(tx, 'media.derivatives.requested@v1', { assetId: id, force: all });
      else await publishEvent(tx, 'media.metadata.refresh@v1', { assetId: id, reason: 'rescan' });
    }
    return rows.length;
  });
  console.log(`queued ${n} asset(s) for ${previews ? 'rendering' : 'a metadata re-read'}`);
} finally {
  await close();
}
