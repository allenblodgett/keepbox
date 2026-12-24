import { lstatSync, mkdtempSync, readlinkSync, renameSync, rmSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openSecret, sealSecret, SecretDecryptionError } from './credentials.ts';
import { LocalBlobStore } from './local.ts';
import { probeStore } from './providers.ts';
import { S3BlobStore } from './s3.ts';

const SECRET = 'a-test-app-secret-that-is-long-enough-0123';

describe('sealed credentials', () => {
  it('round-trips, and every seal is different', () => {
    const a = sealSecret(SECRET, '{"accessKeyId":"AKIA","secretAccessKey":"s3cr3t"}');
    const b = sealSecret(SECRET, '{"accessKeyId":"AKIA","secretAccessKey":"s3cr3t"}');
    expect(a).not.toBe(b);
    expect(a).not.toContain('s3cr3t');
    expect(openSecret(SECRET, a)).toContain('s3cr3t');
  });

  it('refuses a different APP_SECRET, tampering, or another purpose', () => {
    const sealed = sealSecret(SECRET, 'hello');
    expect(() => openSecret(`${SECRET}x`, sealed)).toThrow(SecretDecryptionError);
    const parts = sealed.split('.');
    parts[2] = Buffer.from('jello').toString('base64url');
    expect(() => openSecret(SECRET, parts.join('.'))).toThrow(SecretDecryptionError);
    expect(() => openSecret(SECRET, sealed, 'other')).toThrow(SecretDecryptionError);
  });
});

describe('connection probe', () => {
  const root = mkdtempSync(join(tmpdir(), 'cloud-probe-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('passes every step on a working store and leaves nothing behind', async () => {
    const store = new LocalBlobStore(root);
    const result = await probeStore(store);
    expect(result.ok).toBe(true);
    expect(result.steps.map((s) => s.step)).toEqual([
      'list',
      'write',
      'read',
      'multipart',
      'delete',
    ]);
    const left = [];
    for await (const o of store.list('')) left.push(o.key);
    expect(left).toEqual([]);
  });

  it('reports the failing step with a readable reason', async () => {
    const store = new S3BlobStore({
      endpoint: 'http://127.0.0.1:1',
      region: 'us-east-1',
      bucket: 'nope',
      accessKeyId: 'x',
      secretAccessKey: 'y',
      forcePathStyle: true,
    });
    const result = await probeStore(store);
    expect(result.ok).toBe(false);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]).toMatchObject({ step: 'list', ok: false });
    expect(result.steps[0]!.error).toBeTruthy();
  });
});

describe('folders from before the rename', () => {
  it('adopts .nuvola/ as .keepbox/ and keeps every object', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keepbox-former-'));
    try {
      const first = new LocalBlobStore(dir);
      await first.put('ab/ab-old', Readable.from([Buffer.from('kept since Nuvola')]));
      // What a server that ran as Nuvola left on disk.
      renameSync(join(dir, '.keepbox'), join(dir, '.nuvola'));

      const store = new LocalBlobStore(dir);
      expect(lstatSync(join(dir, '.keepbox')).isDirectory()).toBe(true);
      // Left for a rollback to a release from before the rename.
      expect(readlinkSync(join(dir, '.nuvola'))).toBe('.keepbox');
      new LocalBlobStore(dir); // a second start changes nothing
      const chunks: Buffer[] = [];
      for await (const c of (await store.get('ab/ab-old')).body as AsyncIterable<Buffer>)
        chunks.push(c);
      expect(Buffer.concat(chunks).toString()).toBe('kept since Nuvola');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
