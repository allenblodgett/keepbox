import type { Readable } from 'node:stream';

/**
 * Blob storage contract (ADR-0007, CLOUD-18). Every backend must pass the same
 * contract tests (`contract.test.ts`).
 *
 * - **Opaque, immutable objects.** Keys come from `newBlobKey()`, never from
 *   user paths. A new file version is a new object; objects are never edited.
 * - **Streaming.** Bodies are streamed in and out; nothing is buffered whole.
 * - **Integrity.** `put` computes SHA-256 and size while streaming. If the
 *   caller supplied expected values that don't match, the object is removed
 *   and `IntegrityError` is thrown.
 * - **Atomic publishing.** A reader never sees a partial object. Local writes
 *   go to a temp file and are renamed; S3 objects only appear once the upload
 *   completes. A failed or aborted write leaves nothing behind. A blob only
 *   becomes reachable when a metadata row referencing its key commits, after
 *   the integrity check.
 */
export interface BlobStore {
  readonly kind: 'local' | 's3';
  put(key: string, body: Readable, options?: PutOptions): Promise<PutResult>;
  get(key: string, range?: ByteRange): Promise<BlobStream>;
  head(key: string): Promise<BlobInfo | null>;
  /** Idempotent: deleting a missing key succeeds. */
  delete(key: string): Promise<void>;
  list(prefix: string): AsyncIterable<{ key: string; size: number; lastModified: Date }>;
  /** Verifies the backend is reachable and writable/readable, for readiness checks. */
  check(): Promise<void>;

  /**
   * Multipart (resumable) writes, for large uploads arriving in chunks
   * (CLOUD-19). Parts may be retried; re-sending a part number replaces it.
   * Nothing becomes visible under `key` until `completeMultipart`; `abortMultipart`
   * discards every part.
   */
  createMultipart(
    key: string,
    options?: Pick<PutOptions, 'contentType' | 'encryption'>,
  ): Promise<string>;
  putPart(
    key: string,
    uploadId: string,
    partNumber: number,
    body: Readable,
    options: { size: number; expectedSha256?: string },
  ): Promise<PartResult>;
  /** Assembles the parts in order and verifies the whole object (SHA-256 is computed here). */
  completeMultipart(
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
    options?: Pick<PutOptions, 'expectedSha256' | 'expectedSize'>,
  ): Promise<PutResult>;
  abortMultipart(key: string, uploadId: string): Promise<void>;
}

export interface PartResult {
  partNumber: number;
  etag: string;
  size: number;
  sha256: string;
}

/** S3 requires every part except the last to be at least 5 MiB. */
export const MIN_PART_SIZE = 5 * 1024 * 1024;
export const MAX_PARTS = 10_000;

export interface PutOptions {
  contentType?: string;
  /** If set, the write fails with IntegrityError unless the content matches. */
  expectedSha256?: string;
  expectedSize?: number;
  /**
   * How the bytes are encrypted, if at all. Stored with the object, so readers
   * know how to decrypt. Client-side encryption is a later feature (CLOUD-8);
   * the field exists now so objects written today are self-describing.
   */
  encryption?: EncryptionInfo;
}

export interface EncryptionInfo {
  /** e.g. `none`, `aes-256-gcm`, or `sse-s3` for provider-side encryption. */
  scheme: string;
  keyId?: string;
}

export interface PutResult {
  key: string;
  size: number;
  sha256: string;
}

export interface BlobInfo {
  key: string;
  size: number;
  sha256: string | null;
  contentType: string | null;
  encryption: EncryptionInfo;
}

/** Inclusive byte range, as in HTTP `Range: bytes=start-end`. */
export interface ByteRange {
  start: number;
  end?: number;
}

export interface BlobStream {
  body: Readable;
  /** Bytes in this response (the range length for ranged reads). */
  size: number;
  /** Size of the whole object. */
  totalSize: number;
  contentType: string | null;
}

export class BlobNotFoundError extends Error {
  override name = 'BlobNotFoundError';
  readonly key: string;
  constructor(key: string) {
    super(`blob not found: ${key}`);
    this.key = key;
  }
}

export class IntegrityError extends Error {
  override name = 'IntegrityError';
}

export class InvalidKeyError extends Error {
  override name = 'InvalidKeyError';
}

export class InvalidRangeError extends Error {
  override name = 'InvalidRangeError';
}
