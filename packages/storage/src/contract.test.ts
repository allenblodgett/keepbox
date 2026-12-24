import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BlobNotFoundError,
  IntegrityError,
  InvalidKeyError,
  InvalidRangeError,
  LocalBlobStore,
  newBlobKey,
  S3BlobStore,
  type BlobStore,
} from './index.ts';

/**
 * The storage contract (CLOUD-18). Every backend runs exactly this suite, so
 * the rest of the system can treat them as interchangeable.
 */

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const collect = async (r: Readable) => Buffer.concat(await r.toArray());

/** A stream of `size` pseudo-random bytes produced in chunks, never held whole. */
function generated(size: number, seed = 1): { stream: Readable; sha256: string } {
  const chunk = 1024 * 1024;
  const hash = createHash('sha256');
  const blocks: Buffer[] = [];
  let produced = 0;
  let n = seed;
  // Deterministic: compute the digest up front with the same generator.
  const next = () => {
    const len = Math.min(chunk, size - produced);
    const buf = Buffer.alloc(len);
    for (let i = 0; i < len; i += 4) {
      n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
      buf.writeUInt32LE(n, Math.min(i, len - 4 < 0 ? 0 : len - 4));
    }
    produced += len;
    return buf;
  };
  while (produced < size) blocks.push(next());
  for (const b of blocks) hash.update(b);
  return { stream: Readable.from(blocks), sha256: hash.digest('hex') };
}

interface Backend {
  name: string;
  setup: () => Promise<{ store: BlobStore; teardown: () => Promise<void> }>;
  /** Lists anything left over by failed writes (temp files, multipart parts). */
  leftovers: (store: BlobStore) => Promise<number>;
}

let localRoot = '';
const backends: Backend[] = [
  {
    name: 'local filesystem',
    setup: async () => {
      localRoot = await mkdtemp(join(tmpdir(), 'cloud-blobs-'));
      return {
        store: new LocalBlobStore(localRoot),
        teardown: () => rm(localRoot, { recursive: true, force: true }),
      };
    },
    leftovers: async (store: BlobStore) =>
      (await readdir(join(localRoot, '.tmp')).catch(() => [])).length +
      (await (store as LocalBlobStore).incompleteUploads()).length,
  },
  ...(process.env.KEEPBOX_SKIP_S3_TESTS === '1'
    ? []
    : [
        {
          name: 'S3-compatible',
          setup: () => {
            const env = process.env;
            if (!env.S3_ENDPOINT || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) {
              throw new Error(
                'S3 contract tests need S3_ENDPOINT, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY (see README: Garage via Homebrew).',
              );
            }
            const store = new S3BlobStore({
              endpoint: env.S3_ENDPOINT,
              region: env.S3_REGION ?? 'garage',
              bucket: env.TEST_S3_BUCKET ?? 'cloud-test',
              accessKeyId: env.S3_ACCESS_KEY_ID,
              secretAccessKey: env.S3_SECRET_ACCESS_KEY,
              forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false',
              partSize: 5 * 1024 * 1024,
            });
            return Promise.resolve({
              store,
              teardown: async () => {
                for await (const o of store.list('blobs/')) await store.delete(o.key);
                await store.abortIncompleteUploads();
                store.destroy();
              },
            });
          },
          leftovers: async (store: BlobStore) =>
            (await (store as S3BlobStore).incompleteUploads()).length,
        } satisfies Backend,
      ]),
];

describe.each(backends)('$name backend', (backend) => {
  let store: BlobStore;
  let teardown: () => Promise<void>;
  beforeAll(async () => {
    ({ store, teardown } = await backend.setup());
  });
  afterAll(() => teardown?.());

  it('passes its readiness check', async () => {
    await expect(store.check()).resolves.toBeUndefined();
  });

  it('round-trips bytes and reports size and SHA-256', async () => {
    const key = newBlobKey();
    const data = Buffer.from('hello, private cloud');
    const put = await store.put(key, Readable.from([data]), { contentType: 'text/plain' });
    expect(put).toEqual({ key, size: data.length, sha256: sha(data) });
    const got = await store.get(key);
    expect(got.size).toBe(data.length);
    expect(got.contentType).toBe('text/plain');
    expect(await text(got.body)).toBe('hello, private cloud');
  });

  it('streams large objects (multipart on S3) with a correct checksum', async () => {
    const size = 23 * 1024 * 1024 + 123; // several parts, uneven tail
    const { stream, sha256 } = generated(size);
    const key = newBlobKey();
    const put = await store.put(key, stream, { expectedSha256: sha256, expectedSize: size });
    expect(put.size).toBe(size);
    expect(put.sha256).toBe(sha256);
    const body = await collect((await store.get(key)).body);
    expect(body.length).toBe(size);
    expect(sha(body)).toBe(sha256);
  });

  it('serves byte ranges', async () => {
    const key = newBlobKey();
    await store.put(key, Readable.from([Buffer.from('0123456789')]));
    const mid = await store.get(key, { start: 2, end: 5 });
    expect(mid.size).toBe(4);
    expect(mid.totalSize).toBe(10);
    expect((await collect(mid.body)).toString()).toBe('2345');
    const tail = await store.get(key, { start: 7 });
    expect((await collect(tail.body)).toString()).toBe('789');
    await expect(store.get(key, { start: 10 })).rejects.toBeInstanceOf(InvalidRangeError);
  });

  it('rejects content that doesn’t match the expected checksum and leaves nothing behind', async () => {
    const key = newBlobKey();
    await expect(
      store.put(key, Readable.from([Buffer.from('tampered')]), {
        expectedSha256: sha(Buffer.from('original')),
      }),
    ).rejects.toBeInstanceOf(IntegrityError);
    expect(await store.head(key)).toBeNull();
    await expect(
      store.put(key, Readable.from([Buffer.from('short')]), { expectedSize: 999 }),
    ).rejects.toBeInstanceOf(IntegrityError);
    expect(await store.head(key)).toBeNull();
    expect(await backend.leftovers(store)).toBe(0);
  });

  it('never publishes a partial object when the source stream fails mid-write', async () => {
    const key = newBlobKey();
    const before = await backend.leftovers(store);
    let pushes = 0;
    // Fail after 12 MiB, i.e. after S3 has started a multipart upload and sent parts.
    const failing = new Readable({
      read() {
        if (++pushes <= 3) this.push(randomBytes(4 * 1024 * 1024));
        else this.destroy(new Error('connection reset by client'));
      },
    });
    await expect(store.put(key, failing)).rejects.toThrow(/connection reset/);
    expect(await store.head(key)).toBeNull();
    await expect(store.get(key)).rejects.toBeInstanceOf(BlobNotFoundError);
    expect(await backend.leftovers(store)).toBe(before);
  });

  it('keeps encryption metadata with the object', async () => {
    const key = newBlobKey();
    await store.put(key, Readable.from([Buffer.from('secret')]), {
      encryption: { scheme: 'aes-256-gcm', keyId: 'k1' },
    });
    const info = await store.head(key);
    expect(info?.encryption).toEqual({ scheme: 'aes-256-gcm', keyId: 'k1' });
    expect(info?.size).toBe(6);

    const plain = newBlobKey();
    await store.put(plain, Readable.from([Buffer.from('x')]));
    expect((await store.head(plain))?.encryption.scheme).toBe('none');
  });

  it('reports missing objects clearly and deletes idempotently', async () => {
    const key = newBlobKey();
    expect(await store.head(key)).toBeNull();
    await expect(store.get(key)).rejects.toBeInstanceOf(BlobNotFoundError);
    await store.put(key, Readable.from([Buffer.from('bye')]));
    await store.delete(key);
    await store.delete(key);
    expect(await store.head(key)).toBeNull();
  });

  it('lists objects by prefix', async () => {
    const keys = [newBlobKey(), newBlobKey(), newBlobKey()];
    for (const k of keys) await store.put(k, Readable.from([Buffer.from(k)]));
    const listed: string[] = [];
    for await (const o of store.list('blobs/')) {
      listed.push(o.key);
      expect(o.lastModified.getTime()).toBeGreaterThan(Date.now() - 10 * 60_000);
    }
    for (const k of keys) expect(listed).toContain(k);
    expect(listed.some((k) => k.endsWith('.meta.json') || k.includes('.tmp'))).toBe(false);
  });

  it('refuses keys that could escape storage or collide with internals', async () => {
    for (const bad of [
      '../etc/passwd',
      '/abs/path',
      'blobs/../../x',
      'blobs//x',
      'Blobs/UPPER',
      '',
      'blobs/x/',
    ]) {
      await expect(store.put(bad, Readable.from([Buffer.from('x')]))).rejects.toBeInstanceOf(
        InvalidKeyError,
      );
    }
  });

  describe('multipart (resumable) uploads', () => {
    const MiB = 1024 * 1024;
    const parts = [randomBytes(5 * MiB), randomBytes(5 * MiB), randomBytes(1234)];
    const whole = Buffer.concat(parts);

    async function sendAll(key: string, uploadId: string) {
      const done = [];
      for (const [i, data] of parts.entries()) {
        done.push(
          await store.putPart(key, uploadId, i + 1, Readable.from([data]), {
            size: data.length,
            expectedSha256: sha(data),
          }),
        );
      }
      return done;
    }

    it('assembles parts in order and reports the whole object’s checksum', async () => {
      const key = newBlobKey();
      const uploadId = await store.createMultipart(key, { contentType: 'application/x-test' });
      expect(await store.head(key)).toBeNull(); // nothing visible until completion
      const done = await sendAll(key, uploadId);
      const result = await store.completeMultipart(key, uploadId, done, {
        expectedSha256: sha(whole),
        expectedSize: whole.length,
      });
      expect(result).toEqual({ key, size: whole.length, sha256: sha(whole) });
      expect(sha(await collect((await store.get(key)).body))).toBe(sha(whole));
      expect((await store.head(key))?.contentType).toBe('application/x-test');
      expect(await backend.leftovers(store)).toBe(0);
    });

    it('replaces a part when it is re-sent (retry after a bad transfer)', async () => {
      const key = newBlobKey();
      const uploadId = await store.createMultipart(key);
      const done = await sendAll(key, uploadId);
      // Re-send part 2 with corrupt data, then correct it again.
      const garbage = randomBytes(5 * MiB);
      await store.putPart(key, uploadId, 2, Readable.from([garbage]), { size: garbage.length });
      done[1] = await store.putPart(key, uploadId, 2, Readable.from([parts[1]!]), {
        size: parts[1]!.length,
      });
      const result = await store.completeMultipart(key, uploadId, done);
      expect(result.sha256).toBe(sha(whole));
    });

    it('rejects a part whose checksum doesn’t match, so it can be re-sent', async () => {
      const key = newBlobKey();
      const uploadId = await store.createMultipart(key);
      await expect(
        store.putPart(key, uploadId, 1, Readable.from([parts[0]!]), {
          size: parts[0]!.length,
          expectedSha256: sha(Buffer.from('other')),
        }),
      ).rejects.toBeInstanceOf(IntegrityError);
      await store.abortMultipart(key, uploadId);
    });

    it('survives a part whose connection drops mid-stream, then resumes', async () => {
      const key = newBlobKey();
      const uploadId = await store.createMultipart(key);
      const before = await sendAll(key, uploadId);
      let pushed = 0;
      const dropping = new Readable({
        read() {
          if (pushed++ === 0) this.push(parts[1]!.subarray(0, 2 * MiB));
          else this.destroy(new Error('socket hang up'));
        },
      });
      await expect(
        store.putPart(key, uploadId, 2, dropping, { size: parts[1]!.length }),
      ).rejects.toThrow();
      // The earlier, complete part 2 is still the recorded one; completion succeeds.
      const result = await store.completeMultipart(key, uploadId, before, {
        expectedSha256: sha(whole),
      });
      expect(result.sha256).toBe(sha(whole));
    });

    it('verifies the whole object on completion and publishes nothing on mismatch', async () => {
      const key = newBlobKey();
      const uploadId = await store.createMultipart(key);
      const done = await sendAll(key, uploadId);
      await expect(
        store.completeMultipart(key, uploadId, done, {
          expectedSha256: sha(Buffer.from('not it')),
        }),
      ).rejects.toBeInstanceOf(IntegrityError);
      expect(await store.head(key)).toBeNull();
    });

    it('discards every part on abort', async () => {
      const before = await backend.leftovers(store);
      const key = newBlobKey();
      const uploadId = await store.createMultipart(key);
      await store.putPart(key, uploadId, 1, Readable.from([parts[0]!]), { size: parts[0]!.length });
      expect(await backend.leftovers(store)).toBe(before + 1);
      await store.abortMultipart(key, uploadId);
      expect(await backend.leftovers(store)).toBe(before);
      expect(await store.head(key)).toBeNull();
    });
  });
});
