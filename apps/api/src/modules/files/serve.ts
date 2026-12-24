import type { FileNode, FileVersion } from '@keepbox/files';
import { InvalidRangeError, type BlobStream } from '@keepbox/storage';
import type { FastifyReply } from 'fastify';
import { HttpError } from '../../http-error.ts';

/** Types safe to display inline from our own origin. Everything else downloads. */
const INLINE_SAFE =
  /^(image\/(png|jpeg|gif|webp|avif|heic|heif)|video\/|audio\/|application\/pdf$|text\/plain$)/;

/** RFC 6266/5987 Content-Disposition with a UTF-8 filename. */
export function disposition(type: 'inline' | 'attachment', name: string) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** Parses a single `bytes=start-end` range; multi-range requests get the whole file. */
export function parseRange(
  header: string | undefined,
): { start: number; end?: number } | undefined {
  const m = /^bytes=(\d+)-(\d*)$/.exec(header ?? '');
  if (!m) return undefined;
  return { start: Number(m[1]), ...(m[2] && { end: Number(m[2]) }) };
}

/** Runs an open-content call, mapping an unsatisfiable range to 416. */
export async function openRange<T>(open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (err) {
    if (err instanceof InvalidRangeError) throw new HttpError(416, 'Range not satisfiable');
    throw err;
  }
}

/**
 * Streams a file version with the right headers: type, length, ranges, ETag,
 * a safe Content-Disposition, and the sandbox. Used for signed-in downloads
 * and public links alike.
 */
/** What any downloadable content needs: a name, a type, a content hash and the bytes. */
export interface Servable {
  name: string;
  mimeType: string | null;
  sha256: string;
  stream: BlobStream;
}

/** A file version as servable content. */
export const fileContent = (o: {
  node: FileNode;
  version: FileVersion;
  stream: BlobStream;
}): Servable => ({
  name: o.node.name,
  mimeType: o.version.mimeType,
  sha256: o.version.sha256,
  stream: o.stream,
});

export function sendContent(
  reply: FastifyReply,
  content: Servable,
  options: {
    inline: boolean;
    range: { start: number; end?: number } | undefined;
    /** Defaults to `private, no-cache` (revalidate with the ETag). */
    cacheControl?: string;
  },
) {
  const { stream } = content;
  const type = content.mimeType ?? 'application/octet-stream';
  const inline = options.inline && INLINE_SAFE.test(type);
  sandbox(reply);
  void reply
    .header('content-type', type)
    .header('content-length', stream.size)
    .header('accept-ranges', 'bytes')
    .header('etag', `"${content.sha256}"`)
    .header('cache-control', options.cacheControl ?? 'private, no-cache')
    .header('content-disposition', disposition(inline ? 'inline' : 'attachment', content.name));
  if (options.range) {
    void reply
      .code(206)
      .header(
        'content-range',
        `bytes ${options.range.start}-${options.range.start + stream.size - 1}/${stream.totalSize}`,
      );
  }
  return reply.send(stream.body);
}

/**
 * Headers for any response carrying user content: no sniffing, no scripts,
 * no framing by other sites. PDFs are rendered in the web app with pdf.js from
 * the raw bytes, so they too keep the full sandbox.
 */
export function sandbox(reply: FastifyReply) {
  void reply
    .header('x-content-type-options', 'nosniff')
    .header(
      'content-security-policy',
      "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'",
    )
    .header('cross-origin-resource-policy', 'same-origin');
}
