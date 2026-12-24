import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import type { Readable } from 'node:stream';
import {
  BlobNotFoundError,
  IntegrityError,
  type BlobInfo,
  type BlobStore,
  type BlobStream,
  type ByteRange,
  type PartResult,
  type PutOptions,
  type PutResult,
} from './types.ts';
import { assertValidKey, checkIntegrity, Hasher, resolveRange } from './util.ts';

export interface S3Options {
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Path-style URLs (`endpoint/bucket/key`); needed by most self-hosted servers. */
  forcePathStyle?: boolean;
  /** Ask the provider to encrypt objects at rest (SSE-S3). */
  serverSideEncryption?: boolean;
  /** Multipart part size in bytes (min 5 MiB). */
  partSize?: number;
}

const isNotFound = (err: unknown) =>
  err instanceof S3ServiceException &&
  (err.name === 'NoSuchKey' || err.name === 'NotFound' || err.$metadata.httpStatusCode === 404);

/**
 * S3-compatible backend (AWS S3, Garage, MinIO, Cloudflare R2, Backblaze B2,
 * Ceph RGW…). Large bodies are streamed as multipart uploads. An object only
 * becomes visible when the upload completes, and an interrupted upload is
 * aborted, so nothing partial is left behind.
 */
export class S3BlobStore implements BlobStore {
  readonly kind = 's3' as const;
  readonly #client: S3Client;
  readonly #bucket: string;
  readonly #sse: boolean;
  readonly #partSize: number;

  constructor(options: S3Options) {
    this.#client = new S3Client({
      region: options.region,
      ...(options.endpoint && { endpoint: options.endpoint }),
      forcePathStyle: options.forcePathStyle ?? false,
      credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey },
      // Checksums are computed and verified by this adapter (SHA-256), which
      // works on every provider, unlike the SDK's newer default CRC checksums.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
    this.#bucket = options.bucket;
    this.#sse = options.serverSideEncryption ?? false;
    this.#partSize = Math.max(options.partSize ?? 8 * 1024 * 1024, 5 * 1024 * 1024);
  }

  async put(key: string, body: Readable, options?: PutOptions): Promise<PutResult> {
    assertValidKey(key);
    const hasher = new Hasher();
    const source = body.pipe(hasher);
    body.once('error', (err) => hasher.destroy(err));

    const encryption =
      options?.encryption ?? (this.#sse ? { scheme: 'sse-s3' } : { scheme: 'none' });
    const upload = new Upload({
      client: this.#client,
      params: {
        Bucket: this.#bucket,
        Key: key,
        Body: source,
        ContentType: options?.contentType ?? 'application/octet-stream',
        Metadata: {
          // Known up front only when the caller supplies it; verified below either way.
          ...(options?.expectedSha256 && { sha256: options.expectedSha256.toLowerCase() }),
          'enc-scheme': encryption.scheme,
          ...(encryption.keyId && { 'enc-key-id': encryption.keyId }),
        },
        ...(this.#sse && { ServerSideEncryption: 'AES256' as const }),
      },
      partSize: this.#partSize,
      queueSize: 4,
      leavePartsOnError: false,
    });
    await upload.done();

    try {
      checkIntegrity(hasher, options);
    } catch (err) {
      // The object is unreferenced (nothing in the database points at it yet),
      // so removing it restores the "nothing published" state.
      await this.delete(key);
      throw err;
    }
    return { key, size: hasher.bytes, sha256: hasher.sha256 };
  }

  async get(key: string, range?: ByteRange): Promise<BlobStream> {
    assertValidKey(key);
    let header: string | undefined;
    let totalSize: number | undefined;
    if (range) {
      const info = await this.head(key);
      if (!info) throw new BlobNotFoundError(key);
      totalSize = info.size;
      const { start, end } = resolveRange(range, info.size);
      header = `bytes=${start}-${end}`;
    }
    try {
      const res = await this.#client.send(
        new GetObjectCommand({ Bucket: this.#bucket, Key: key, ...(header && { Range: header }) }),
      );
      const size = res.ContentLength ?? 0;
      return {
        body: res.Body as Readable,
        size,
        totalSize: totalSize ?? size,
        contentType: res.ContentType ?? null,
      };
    } catch (err) {
      if (isNotFound(err)) throw new BlobNotFoundError(key);
      throw err;
    }
  }

  async head(key: string): Promise<BlobInfo | null> {
    assertValidKey(key);
    try {
      const res = await this.#client.send(
        new HeadObjectCommand({ Bucket: this.#bucket, Key: key }),
      );
      const meta = res.Metadata ?? {};
      return {
        key,
        size: res.ContentLength ?? 0,
        sha256: meta.sha256 ?? null,
        contentType: res.ContentType ?? null,
        encryption: {
          scheme: meta['enc-scheme'] ?? (res.ServerSideEncryption ? 'sse-s3' : 'none'),
          ...(meta['enc-key-id'] && { keyId: meta['enc-key-id'] }),
        },
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    assertValidKey(key);
    await this.#client.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: key }));
  }

  async *list(prefix: string): AsyncIterable<{ key: string; size: number; lastModified: Date }> {
    let token: string | undefined;
    do {
      const res = await this.#client.send(
        new ListObjectsV2Command({
          Bucket: this.#bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      for (const obj of res.Contents ?? []) {
        if (obj.Key)
          yield {
            key: obj.Key,
            size: obj.Size ?? 0,
            lastModified: obj.LastModified ?? new Date(0),
          };
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
  }

  // ---- multipart (resumable uploads, CLOUD-19) ------------------------------

  async createMultipart(
    key: string,
    options?: Pick<PutOptions, 'contentType' | 'encryption'>,
  ): Promise<string> {
    assertValidKey(key);
    const encryption =
      options?.encryption ?? (this.#sse ? { scheme: 'sse-s3' } : { scheme: 'none' });
    const res = await this.#client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.#bucket,
        Key: key,
        ContentType: options?.contentType ?? 'application/octet-stream',
        Metadata: {
          'enc-scheme': encryption.scheme,
          ...(encryption.keyId && { 'enc-key-id': encryption.keyId }),
        },
        ...(this.#sse && { ServerSideEncryption: 'AES256' as const }),
      }),
    );
    if (!res.UploadId) throw new Error('S3 did not return an upload id');
    return res.UploadId;
  }

  async putPart(
    key: string,
    uploadId: string,
    partNumber: number,
    body: Readable,
    options: { size: number; expectedSha256?: string },
  ): Promise<PartResult> {
    assertValidKey(key);
    const hasher = new Hasher();
    const source = body.pipe(hasher);
    // If the client's connection drops, the SDK would otherwise wait forever for
    // the rest of the declared ContentLength: abort the request instead.
    const abort = new AbortController();
    let sourceError: unknown;
    body.once('error', (err) => {
      sourceError = err;
      hasher.destroy(err);
      abort.abort(err);
    });
    hasher.on('error', () => {}); // surfaced through the rejected send below
    let res;
    try {
      res = await this.#client.send(
        new UploadPartCommand({
          Bucket: this.#bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
          Body: source,
          ContentLength: options.size,
        }),
        { abortSignal: abort.signal },
      );
    } catch (err) {
      throw sourceError ?? err;
    }
    // A part that fails verification is simply not recorded; the client re-sends it,
    // which replaces it on the server.
    checkIntegrity(hasher, {
      expectedSize: options.size,
      ...(options.expectedSha256 && { expectedSha256: options.expectedSha256 }),
    });
    if (!res.ETag) throw new Error('S3 did not return a part ETag');
    return { partNumber, etag: res.ETag, size: hasher.bytes, sha256: hasher.sha256 };
  }

  async completeMultipart(
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
    options?: Pick<PutOptions, 'expectedSha256' | 'expectedSize'>,
  ): Promise<PutResult> {
    assertValidKey(key);
    await this.#client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.#bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: [...parts]
            .sort((a, b) => a.partNumber - b.partNumber)
            .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
        },
      }),
    );
    // S3 assembles server-side but can't give us a SHA-256 of the whole
    // object, so read it back once to compute and verify it.
    const hasher = new Hasher();
    const { body } = await this.get(key);
    for await (const chunk of body.pipe(hasher)) void chunk;
    try {
      checkIntegrity(hasher, options);
    } catch (err) {
      await this.delete(key);
      throw err instanceof IntegrityError ? err : new IntegrityError(String(err));
    }
    return { key, size: hasher.bytes, sha256: hasher.sha256 };
  }

  async abortMultipart(key: string, uploadId: string): Promise<void> {
    assertValidKey(key);
    await this.#client
      .send(new AbortMultipartUploadCommand({ Bucket: this.#bucket, Key: key, UploadId: uploadId }))
      .catch((err: unknown) => {
        if (!isNotFound(err) && (err as { name?: string }).name !== 'NoSuchUpload') throw err;
      });
  }

  /**
   * Multipart uploads that were started but never completed or aborted. They
   * cost storage without being visible. Maintenance aborts stale ones (CLOUD-8).
   */
  async incompleteUploads(): Promise<{ key: string; uploadId: string; initiated: Date | null }[]> {
    const res = await this.#client.send(new ListMultipartUploadsCommand({ Bucket: this.#bucket }));
    return (res.Uploads ?? []).map((u) => ({
      key: u.Key ?? '',
      uploadId: u.UploadId ?? '',
      initiated: u.Initiated ?? null,
    }));
  }

  /** Aborts incomplete multipart uploads started before `olderThan` (default: all). Returns how many. */
  async abortIncompleteUploads(olderThan = new Date()): Promise<number> {
    let n = 0;
    for (const u of await this.incompleteUploads()) {
      if (u.initiated && u.initiated > olderThan) continue;
      await this.#client.send(
        new AbortMultipartUploadCommand({ Bucket: this.#bucket, Key: u.key, UploadId: u.uploadId }),
      );
      n++;
    }
    return n;
  }

  /** Cheap reachability and permission check, for readiness and the admin "test connection" button. */
  async check(): Promise<void> {
    await this.#client.send(new ListObjectsV2Command({ Bucket: this.#bucket, MaxKeys: 1 }));
  }

  destroy() {
    this.#client.destroy();
  }
}
