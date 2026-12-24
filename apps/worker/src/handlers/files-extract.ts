import type { ArchiveExtractor } from '@keepbox/files';
import { defineHandler } from '@keepbox/queue';

/**
 * Unpacks a zip (CLOUD-51) on the `ingest` queue. The work happens in
 * `prepare`, outside the handler's transaction: an archive can take a long
 * time, and every extracted file commits on its own. A retry after a crash
 * resumes after the last finished entry.
 */
export function filesExtractHandlers(deps: { extractor: ArchiveExtractor }) {
  return [
    defineHandler({
      name: 'files.extract',
      event: 'files.extract.requested@v1',
      async prepare({ event, log }) {
        await deps.extractor.run(event.payload.jobId, log);
      },
      async handle() {
        // Everything was recorded as it happened.
      },
    }),
  ];
}
