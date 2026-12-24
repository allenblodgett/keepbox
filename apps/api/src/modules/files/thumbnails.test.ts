import { readFile } from 'node:fs/promises';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '@keepbox/logger';
import { Renderer } from '@keepbox/media';
import { makeMediaFixtures } from '@keepbox/media/testing';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  type Harness,
} from '../../../test/harness.ts';
import { FileThumbnails, thumbnailKind } from './thumbnails.ts';

/** Thumbnails for Files (CLOUD-59). */
const office = 'http://127.0.0.1:9980'; // the dev office server (docker compose), when running
const officeUp = await fetch(`${office}/hosting/discovery`, { signal: AbortSignal.timeout(2000) })
  .then((r) => r.ok)
  .catch(() => false);
let h: Harness;
let fixtures: Awaited<ReturnType<typeof makeMediaFixtures>>;
let me: { token: string; id: string; space: string };
let other: { token: string; id: string };

async function upload(name: string, data: Buffer | string) {
  const res = await h.app.inject({
    method: 'PUT',
    url: `/api/v1/files/content?spaceId=${me.space}&name=${encodeURIComponent(name)}`,
    headers: { authorization: `Bearer ${me.token}`, 'content-type': 'application/octet-stream' },
    payload: data,
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ node: { id: string }; version: { id: string } }>();
}
const thumbnail = (
  id: string,
  token = me.token,
  headers: Record<string, string> = {},
  query = '',
) =>
  h.app.inject({
    method: 'GET',
    url: `/api/v1/files/${id}/thumbnail${query}`,
    headers: { authorization: `Bearer ${token}`, ...headers },
  });

beforeAll(async () => {
  h = await createHarness();
  fixtures = await makeMediaFixtures();
  const admin = await createAdmin(h);
  const people = await Promise.all(
    ['Thea', 'Otto'].map(async (name) => {
      const { email, id } = await createUser(h, admin.token, name);
      const { token } = await login(h, email);
      const spaces = (await call(h, 'GET', '/spaces', { token })).json<
        { id: string; kind: string }[]
      >();
      return { token, id, space: spaces.find((s) => s.kind === 'personal')!.id };
    }),
  );
  me = people[0]!;
  other = people[1]!;
}, 60_000);
afterAll(async () => {
  await fixtures?.cleanup();
  await h.close();
});

describe('thumbnails', () => {
  it('knows what can have one', () => {
    expect(thumbnailKind('IMG_1.HEIC', null)).toBe('photo');
    expect(thumbnailKind('DSC_1234.dng', 'application/octet-stream')).toBe('photo');
    expect(thumbnailKind('clip.mov', null)).toBe('video');
    expect(thumbnailKind('Budget.xlsx', null)).toBe('document');
    expect(thumbnailKind('notes.txt', 'text/plain')).toBeNull();
    expect(thumbnailKind('logo.svg', 'image/svg+xml')).toBeNull();
  });

  it('makes small WebP previews of photos (RAW too) and videos, only for people who can see the file', async () => {
    for (const [name, path] of [
      ['IMG_0704.jpg', fixtures.tagged],
      ['DSC_1234.dng', fixtures.raw],
      ...(fixtures.video ? [['clip.mp4', fixtures.video]] : []),
    ] as const) {
      const { node, version } = await upload(name, await readFile(path));
      const res = await thumbnail(node.id);
      expect(res.statusCode, `${name}: ${res.body}`).toBe(200);
      expect(res.headers['content-type']).toBe('image/webp');
      const meta = await sharp(res.rawPayload).metadata();
      expect(meta.format).toBe('webp');
      expect(Math.max(meta.width, meta.height)).toBeLessThanOrEqual(512);
      // Cached for good when asked for by version; unchanged since → 304.
      const pinned = await thumbnail(node.id, me.token, {}, `?v=${version.id}`);
      expect(pinned.headers['cache-control']).toContain('immutable');
      expect(
        (await thumbnail(node.id, me.token, { 'if-none-match': `"${version.id}"` })).statusCode,
      ).toBe(304);
      // Someone else can't see it, so there's nothing to show them.
      expect((await thumbnail(node.id, other.token)).statusCode).toBe(404);
    }
  });

  it('can make a thumbnail ahead of time, which the next request then serves', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'thumbs-warm-'));
    const renderer = new Renderer();
    const thumbs = new FileThumbnails(h.files, renderer, {
      cacheDir: dir,
      officeUrl: () => Promise.resolve(null),
      log: createLogger({ service: 'test', level: 'silent' }),
    });
    try {
      const { node, version } = await upload('warm.jpg', await readFile(fixtures.tagged));
      expect(await thumbs.warm(node.id)).toBe(true);
      expect((await readdir(dir)).includes(`${version.id}.webp`)).toBe(true);
      // Served from the cache, still only to people who can see the file.
      expect((await thumbs.get(me.id, node.id))?.versionId).toBe(version.id);
      await expect(thumbs.get(other.id, node.id)).rejects.toThrow();
      // Nothing to make for files without a preview.
      expect(await thumbs.warm((await upload('warm.txt', 'text')).node.id)).toBe(false);
    } finally {
      await renderer.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('has none for files it can’t preview, or damaged ones', async () => {
    const text = await upload('notes.txt', 'hello');
    expect((await thumbnail(text.node.id)).statusCode).toBe(404);
    const broken = await upload('broken.jpg', 'not really a jpeg');
    expect((await thumbnail(broken.node.id)).statusCode).toBe(404);
    expect((await thumbnail(broken.node.id)).statusCode).toBe(404); // remembered, not retried
  });

  it.skipIf(!officeUp)(
    'renders the first page of PDFs and office documents with the office server',
    async () => {
      // A real PDF and DOCX, made by the office server from text.
      const convert = async (format: string) => {
        const form = new FormData();
        form.append('data', new Blob(['Quarterly report\n\nRevenue grew.']), 'report.txt');
        const res = await fetch(`${office}/cool/convert-to/${format}`, {
          method: 'POST',
          body: form,
        });
        return Buffer.from(await res.arrayBuffer());
      };
      const dir = await mkdtemp(join(tmpdir(), 'thumbs-'));
      const renderer = new Renderer();
      const thumbs = new FileThumbnails(h.files, renderer, {
        cacheDir: dir,
        officeUrl: () => Promise.resolve(office),
        log: createLogger({ service: 'test', level: 'silent' }),
      });
      try {
        for (const format of ['pdf', 'docx']) {
          const { node } = await upload(`report.${format}`, await convert(format));
          const result = await thumbs.get(me.id, node.id);
          expect(result, format).not.toBeNull();
          const meta = await sharp(result!.data).metadata();
          expect(meta.format).toBe('webp');
          // A portrait page.
          expect(meta.height).toBeGreaterThan(meta.width);
        }
      } finally {
        await renderer.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
