import { availableParallelism } from 'node:os';
import { mediaDerivativeHandlers, mediaVideoHandlers } from './media-derivatives.ts';
import { mediaFaceHandlers } from './media-faces.ts';
import { mediaFingerprintHandlers } from './media-fingerprints.ts';
import { mediaMetadataHandlers } from './media-metadata.ts';
import { notificationHandlers } from '@keepbox/notifications';
import { filesExtractHandlers } from './files-extract.ts';
import { filesThumbnailHandlers } from './files-thumbnails.ts';
import type { WebhookService } from '@keepbox/webhooks';

/**
 * Every queue's handlers, wired with what they need. Photos is its own app
 * (CLOUD-4): uploads go straight into the library, so nothing is imported
 * from Files any more; `files.version.created` only warms Files thumbnails.
 */
export function createHandlers(
  deps: Parameters<typeof mediaMetadataHandlers>[0] &
    Parameters<typeof mediaDerivativeHandlers>[0] &
    Parameters<typeof mediaFaceHandlers>[0] &
    Parameters<typeof notificationHandlers>[0] &
    Partial<Parameters<typeof filesExtractHandlers>[0]> &
    Partial<Parameters<typeof filesThumbnailHandlers>[0]> & {
      webhooks?: { service: WebhookService; publicUrl: string };
    },
) {
  return {
    media: [...mediaMetadataHandlers(deps)],
    previews: [...mediaDerivativeHandlers(deps), ...mediaFingerprintHandlers(deps)],
    thumbnails: deps.thumbnails ? [...filesThumbnailHandlers({ thumbnails: deps.thumbnails })] : [],
    faces: [...mediaFaceHandlers(deps)],
    videos: [...mediaVideoHandlers(deps)],
    notifications: [...notificationHandlers(deps)],
    ingest: deps.extractor ? [...filesExtractHandlers({ extractor: deps.extractor })] : [],
    webhooks: deps.webhooks ? [...deps.webhooks.service.handlers(deps.webhooks.publicUrl)] : [],
  } as const;
}

/** How many jobs of each queue one worker process runs at once (bounded resources, CLOUD-24). */
// Rendering and metadata scale with the machine: one job at a time left a
// 24-core server mostly idle while a big "Add to Photos" took days.
const cpus = availableParallelism();
/** Lock durations for queues whose jobs run long (default one minute). */
export const LOCK_DURATION_MS: Record<string, number> = {
  previews: 5 * 60_000,
  videos: 15 * 60_000,
  ingest: 5 * 60_000,
};

export const CONCURRENCY: Record<string, number> = {
  media: Math.max(2, Math.min(6, Math.floor(cpus / 6))),
  previews: Math.max(1, Math.min(8, Math.floor(cpus / 4))),
  // Each job is one small render; FileThumbnails itself caps renders at half the CPUs.
  thumbnails: 4,
  faces: 1,
  // Each video transcode can use most of a gigabyte and many cores.
  videos: 1,
  notifications: 4,
  ingest: 2,
  webhooks: 4,
};
