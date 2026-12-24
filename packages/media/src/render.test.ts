import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFile } from 'node:fs/promises';
import { allowedContainer, RECIPES, Renderer, RenderError, scratchName } from './render.ts';
import { makeMediaFixtures } from './testing.ts';

let fx: Awaited<ReturnType<typeof makeMediaFixtures>>;
let renderer: Renderer;
let out: string;

beforeAll(async () => {
  fx = await makeMediaFixtures();
  renderer = new Renderer({ threads: 1 });
}, 60_000);
afterAll(async () => {
  await renderer.close();
  await fx.cleanup();
});

const scratch = async () => (out = await mkdtemp(join(tmpdir(), 'cloud-render-')));
const size = async (path: string) => {
  const m = await sharp(path).metadata();
  return [m.width, m.height, m.format];
};

describe('rendering', () => {
  it('makes a WebP thumbnail and preview, turned the right way up', async () => {
    await scratch();
    const [thumb, preview] = await renderer.renderPhoto(fx.tagged, out, {
      name: 'IMG_0704.jpg',
      orientation: 6,
    });
    // Stored 64×48 with "rotate 90": shown 48×64. Small images are never enlarged.
    expect(await size(thumb.path)).toEqual([48, 64, 'webp']);
    expect(thumb).toMatchObject({
      kind: 'thumb',
      recipe: RECIPES.thumb.version,
      width: 48,
      height: 64,
      mimeType: 'image/webp',
    });
    expect(preview).toMatchObject({ kind: 'preview', width: 48, height: 64 });
    await rm(out, { recursive: true });
  });

  it('uses a RAW file’s embedded camera preview', async () => {
    await scratch();
    const [thumb] = await renderer.renderPhoto(fx.raw, out, {
      name: 'DSC_1234.dng',
      orientation: null,
    });
    // The embedded preview is 40×30 (the sensor image is 80×60).
    expect(await size(thumb.path)).toEqual([40, 30, 'webp']);
    await rm(out, { recursive: true });
  });

  it('gives videos a poster and thumbnail, and leaves browser-ready MP4 alone', async (ctx) => {
    if (!fx.video) ctx.skip();
    await scratch();
    const { renditions } = await renderer.renderVideo(fx.video!, out);
    expect(renditions.map((r) => r.kind).sort()).toEqual(['poster', 'thumb']);
    expect(renditions.find((r) => r.kind === 'poster')).toMatchObject({ width: 160, height: 90 });
    await rm(out, { recursive: true });
  });

  it('re-packages H.264 from a .mov, and transcodes codecs browsers can’t play', async (ctx) => {
    if (!fx.mov || !fx.avi) ctx.skip();
    await scratch();
    const mov = (await renderer.renderVideo(fx.mov!, out)).renditions.find(
      (r) => r.kind === 'video',
    );
    expect(mov).toMatchObject({ mimeType: 'video/mp4', width: 320, height: 240 });
    await rm(out, { recursive: true });
    await scratch();
    const avi = await renderer.renderVideo(fx.avi!, out);
    expect(avi.probe.videoCodec).toBe('mpeg4');
    const video = avi.renditions.find((r) => r.kind === 'video')!;
    expect(video).toMatchObject({ mimeType: 'video/mp4', height: 240 });
    expect((await stat(video.path)).size).toBeGreaterThan(0);
    await rm(out, { recursive: true });
  });

  it('makes heavy video streamable: 1080p at most (portrait too), capped bit rate', async (ctx) => {
    if (!fx.video) ctx.skip();
    await scratch();
    // A portrait H.264 MP4 over 1080 wide, like a 4K phone video (just smaller and short).
    const tall = join(out, 'tall.mp4');
    await promisify(execFile)('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=1200x1600:rate=30:duration=1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-y',
      tall,
    ]);
    const { renditions } = await renderer.renderVideo(tall, out);
    const video = renditions.find((r) => r.kind === 'video')!;
    expect(video).toMatchObject({ mimeType: 'video/mp4', width: 1080, height: 1440 });
    await rm(out, { recursive: true });
  });

  it('stays within its limits: oversized images are refused, overlong videos get no transcode', async (ctx) => {
    const tight = new Renderer({ maxPixels: 100, maxVideoSeconds: 0 });
    try {
      await scratch();
      await expect(
        tight.renderPhoto(fx.tagged, out, { name: 'IMG_0704.jpg', orientation: 6 }),
      ).rejects.toThrow();
      if (!fx.avi) ctx.skip();
      const { renditions } = await new Renderer({ maxVideoSeconds: 0 }).renderVideo(fx.avi!, out);
      expect(renditions.map((r) => r.kind)).not.toContain('video');
    } finally {
      await tight.close();
      await rm(out, { recursive: true, force: true });
    }
  });

  it('decodes through ffmpeg whatever the file is called', async () => {
    // A .jpg path would make ffmpeg pick image2, which isn't allowed; the
    // fallback has to let the content choose (jpeg_pipe).
    await scratch();
    const { copyFile } = await import('node:fs/promises');
    const jpg = join(fx.dir, 'fallback.jpg');
    await copyFile(fx.tagged, jpg);
    const [thumb] = await renderer.renderPhoto(jpg, out, {
      name: 'IMG_0001.heic',
      orientation: null,
    });
    expect((await size(thumb.path))[2]).toBe('webp');
    await rm(out, { recursive: true });
  });

  it('says plainly when nothing can decode a file', async () => {
    await scratch();
    const bogus = join(fx.dir, 'not-really.heic');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(bogus, 'nope');
    await expect(
      renderer.renderPhoto(bogus, out, { name: 'not-really.heic', orientation: null }),
    ).rejects.toBeInstanceOf(RenderError);
    await rm(out, { recursive: true });
  });
});

describe('untrusted input', () => {
  it('names scratch copies so the uploader’s extension can’t pick the demuxer', () => {
    expect(scratchName('IMG_1.MOV', 'video')).toBe('original.mov');
    expect(scratchName('DSC_1.nef', 'photo')).toBe('original.nef');
    expect(scratchName('evil.m3u8', 'video')).toBe('original.video');
    expect(scratchName('evil.ffconcat', 'photo')).toBe('original.photo');
    expect(scratchName('clip.mp4', 'photo')).toBe('original.photo'); // wrong kind
    expect(scratchName(null, 'video')).toBe('original.video');
  });

  it('accepts real containers and refuses playlists and indirection', () => {
    expect(allowedContainer('mov,mp4,m4a,3gp,3g2,mj2')).toBe(true);
    expect(allowedContainer('matroska,webm')).toBe(true);
    expect(allowedContainer('png_pipe')).toBe(true);
    for (const bad of [
      'hls',
      'applehttp',
      'concat',
      'ffconcat',
      'tee',
      'image2',
      'tty',
      'lavfi',
      '',
    ])
      expect(allowedContainer(bad)).toBe(false);
  });

  it('refuses an HLS playlist pointing at local files and internal URLs, opening neither', async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      res.end('x');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    // Segment names end in allowed extensions, as an attacker's would.
    const playlist = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:1',
      '#EXTINF:1,',
      'file:///etc/passwd',
      ...(fx.video ? ['#EXTINF:1,', `file://${fx.video}`] : []),
      '#EXTINF:1,',
      `http://127.0.0.1:${port}/segment.ts`,
      '#EXT-X-ENDLIST',
      '',
    ].join('\n');
    try {
      // Both the uploader's own name and the neutral scratch name.
      for (const name of ['evil.m3u8', scratchName('evil.m3u8', 'video')]) {
        const path = join(fx.dir, name);
        await writeFile(path, playlist);
        await scratch();
        await expect(renderer.renderVideo(path, out)).rejects.toBeInstanceOf(Error);
        await expect(renderer.renderPlayable(path, out)).rejects.toBeInstanceOf(Error);
        await expect(
          renderer.renderThumbnail(path, out, { name: 'evil.m3u8', kind: 'video' }),
        ).rejects.toBeInstanceOf(Error);
        // A "photo" sharp can't read falls back to ffmpeg, which must refuse it too.
        await expect(
          renderer.renderPhoto(path, out, { name: 'evil.m3u8', orientation: null }),
        ).rejects.toBeInstanceOf(RenderError);
        await rm(out, { recursive: true, force: true });
      }
      expect(hits).toBe(0);
    } finally {
      server.close();
    }
  });
});
