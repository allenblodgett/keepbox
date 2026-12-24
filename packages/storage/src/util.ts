import { createHash, randomUUID } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';
import {
  IntegrityError,
  InvalidKeyError,
  InvalidRangeError,
  type ByteRange,
  type PutOptions,
} from './types.ts';

/**
 * A new object key. Keys are random and never derived from file names or
 * paths, so renames and moves never touch storage and keys reveal nothing. The
 * two-character prefix spreads objects across directories and S3 partitions.
 */
export function newBlobKey(): string {
  const id = randomUUID();
  return `blobs/${id.slice(0, 2)}/${id}`;
}

const KEY = /^[a-z0-9][a-z0-9/_.-]{0,500}$/;

/** Rejects anything that could escape the storage root or confuse a backend. */
export function assertValidKey(key: string): void {
  if (!KEY.test(key) || key.includes('..') || key.includes('//') || key.endsWith('/')) {
    throw new InvalidKeyError(`invalid blob key: ${JSON.stringify(key)}`);
  }
}

/** Passes bytes through while computing their SHA-256 and count. */
export class Hasher extends Transform {
  readonly #hash = createHash('sha256');
  /** Bytes seen so far. (Not `size`: the AWS SDK reads a stream's `size` as its total length.) */
  bytes = 0;
  #digest: string | undefined;

  override _transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback) {
    this.#hash.update(chunk);
    this.bytes += chunk.length;
    done(null, chunk);
  }

  get sha256(): string {
    return (this.#digest ??= this.#hash.digest('hex'));
  }
}

export function checkIntegrity(hasher: Hasher, options: PutOptions | undefined): void {
  if (options?.expectedSize !== undefined && hasher.bytes !== options.expectedSize) {
    throw new IntegrityError(
      `size mismatch: expected ${options.expectedSize}, got ${hasher.bytes}`,
    );
  }
  if (options?.expectedSha256 && hasher.sha256 !== options.expectedSha256.toLowerCase()) {
    throw new IntegrityError(
      `checksum mismatch: expected ${options.expectedSha256}, got ${hasher.sha256}`,
    );
  }
}

/** Validates a range against an object size and returns the inclusive end. */
export function resolveRange(range: ByteRange, totalSize: number): { start: number; end: number } {
  const end = Math.min(range.end ?? totalSize - 1, totalSize - 1);
  if (
    !Number.isInteger(range.start) ||
    range.start < 0 ||
    range.start > end ||
    range.start >= totalSize
  ) {
    throw new InvalidRangeError(
      `range ${range.start}-${range.end ?? ''} not satisfiable for ${totalSize} bytes`,
    );
  }
  return { start: range.start, end };
}
