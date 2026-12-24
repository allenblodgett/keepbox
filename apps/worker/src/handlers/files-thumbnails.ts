import type { FileThumbnails } from '@keepbox/media';
import { defineHandler } from '@keepbox/queue';

/**
 * Makes a Files thumbnail as soon as a photo or video arrives, on its own
 * `thumbnails` queue, so a newly uploaded or imported folder shows its
 * previews without waiting for each one as it scrolls into view. The API's
 * GET /files/:id/thumbnail reads the same cache (and still makes any that
 * are missing, documents included).
 */
export function filesThumbnailHandlers(deps: { thumbnails: FileThumbnails }) {
  return [
    defineHandler({
      name: 'files.thumbnail',
      event: 'files.version.created@v1',
      async prepare({ event, log }) {
        try {
          await deps.thumbnails.warm(event.payload.nodeId);
        } catch (err) {
          // Deleted or moved out of reach since: nothing to do; it's made on request otherwise.
          log.debug({ err, nodeId: event.payload.nodeId }, 'no thumbnail made ahead');
        }
      },
      async handle() {
        // Nothing to record: the thumbnail is a cache file.
      },
    }),
  ];
}
