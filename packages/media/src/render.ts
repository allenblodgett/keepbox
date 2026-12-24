import { execFile, spawn } from 'node:child_process';
import { copyFile, link, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ExifTool } from 'exiftool-vendored';
import sharp, { type Sharp } from 'sharp';
import { MEDIA_EXTENSIONS } from './metadata.ts';

const execFileAsync = promisify(execFile);

/**
 * Rendering recipes (CLOUD-24). Bumping a version makes the pipeline
 * regenerate that kind for every asset (old renditions are replaced, and
 * their blobs reclaimed by garbage collection).
 */
export const RECIPES = {
  /** Grid thumbnails: fit within 512×512, WebP. */
  thumb: { version: 1, size: 512, quality: 75 },
  /** Full-screen viewing: fit within 2048×2048, WebP. */
  preview: { version: 1, size: 2048, quality: 82 },
  /** Video poster frame: fit within 1280×1280, WebP. */
  poster: { version: 1, size: 1280, quality: 80 },
  /**
   * Streamable video: H.264/AAC MP4, faststart, at most 1080p and about 8 Mbps,
   * made whenever the original won't play everywhere or is too heavy to stream
   * over a home connection's upload (4K iPhone video runs at ~50 Mbps).
   */
  video: { version: 2, maxSide: 1080, crf: 23, maxrateKbps: 8000, streamableKbps: 12_000 },
} as const;

export type RenditionKind = keyof typeof RECIPES;

export interface Rendition {
  kind: RenditionKind;
  recipe: number;
  path: string;
  mimeType: string;
  width: number | null;
  height: number | null;
}

/** RAW formats whose embedded camera preview beats decoding the sensor data ourselves. */
const RAW =
  /\.(3fr|arw|cr2|cr3|crw|dng|erf|fff|iiq|k25|kdc|mef|mos|mrw|nef|nrw|orf|pef|raf|raw|rw2|rwl|sr2|srf|srw|x3f)$/i;

/** Formats sharp (libvips) can't decode in its prebuilt form (HEVC is patent-encumbered). */
const NEEDS_FALLBACK = /\.(heic|heif)$/i;

/** Video every major browser plays as-is (Firefox included). */
const PLAYABLE_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1']);
const PLAYABLE_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis']);

/**
 * Demuxers ffmpeg/ffprobe may use on uploaded files (`-format_whitelist`; an
 * entry matches any name in a demuxer's own list, e.g. `mov` covers
 * "mov,mp4,m4a,3gp,3g2,mj2"). Real media containers and single-image pipes
 * only: no playlists or indirection (hls, concat, tee, image2 sequences,
 * lavfi, sdp/rtp, tty…), which could make the decoder open other files on
 * this server or URLs on the network. Names are the same in ffmpeg 5.1–9.
 */
export const ALLOWED_DEMUXERS = [
  'mov',
  'matroska',
  'avi',
  'mpegts',
  'mpeg',
  'asf',
  'flv',
  'ogg',
  'mxf',
  'dv',
  'gif',
  'png_pipe',
  'jpeg_pipe',
  'webp_pipe',
  'tiff_pipe',
  'bmp_pipe',
  'jpegxl_pipe',
] as const;

/**
 * Input options for every ffmpeg/ffprobe run on a file: local files only
 * (no http, ftp, data:, subfile… even inside a container), and only the
 * demuxers above, however the file is named or what it claims to be.
 */
export const SAFE_INPUT = [
  '-protocol_whitelist',
  'file',
  '-format_whitelist',
  ALLOWED_DEMUXERS.join(','),
] as const;

const ALLOWED_CONTAINER = new Set<string>(ALLOWED_DEMUXERS);

/** True when an ffprobe `format_name` (a comma-separated list) is one of the allowed demuxers. */
export function allowedContainer(formatName: string): boolean {
  return formatName.split(',').some((n) => ALLOWED_CONTAINER.has(n.trim()));
}

/**
 * The scratch file name for an uploaded original. The uploader's extension is
 * kept only when it's a known media extension of the same kind (RAW previews
 * need it); anything else (`.m3u8`, `.txt`, `.ffconcat`…) gets a neutral
 * extension no demuxer claims, so the name can't pick how ffmpeg reads it.
 */
export function scratchName(name: string | null, kind: 'photo' | 'video'): string {
  const ext = name?.toLowerCase().match(/\.([a-z0-9]{1,8})$/)?.[1];
  return ext && MEDIA_EXTENSIONS[ext] === kind ? `original.${ext}` : `original.${kind}`;
}

/** At most `n` at a time; the rest wait their turn, in order. */
class Slots {
  #free: number;
  readonly #waiting: (() => void)[] = [];
  constructor(n: number) {
    this.#free = Math.max(1, n);
  }
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free--;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free++;
    }
  }
}

export class RenderError extends Error {
  override name = 'RenderError';
}

interface Probe {
  container: string;
  /** The container's major brand (MP4/QuickTime family), e.g. "qt  " for a .mov. */
  brand: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  /** Overall bit rate, kbit/s. */
  bitrateKbps: number | null;
}

/**
 * Renders thumbnails, previews, posters and playable video. Resource use is
 * bounded: sharp runs one image at a time with no cache and a pixel limit,
 * ffmpeg gets a thread cap and a wall-clock timeout, and only one ExifTool
 * process is used for preview extraction.
 */
export class Renderer {
  readonly #exiftool: ExifTool;
  readonly #ffmpeg: string;
  readonly #ffprobe: string;
  readonly #threads: number;
  readonly #maxPixels: number;
  readonly #maxVideoSeconds: number;
  readonly #transcodes: Slots;

  constructor(
    options: {
      ffmpeg?: string;
      ffprobe?: string;
      /** ffmpeg threads per job. */
      threads?: number;
      /** Refuse images larger than this (decompression bombs). */
      maxPixels?: number;
      /** Longest video that gets a playable rendition (poster frames are always made). */
      maxVideoSeconds?: number;
      /**
       * Video transcodes at once, however many render jobs run (each ffmpeg
       * decoding 4K can take most of a gigabyte; six at once swamped a 12 GB server).
       */
      videoTranscodes?: number;
    } = {},
  ) {
    this.#exiftool = new ExifTool({ maxProcs: 1, taskTimeoutMillis: 60_000 });
    this.#ffmpeg = options.ffmpeg ?? 'ffmpeg';
    this.#ffprobe = options.ffprobe ?? 'ffprobe';
    this.#threads = options.threads ?? 2;
    this.#maxPixels = options.maxPixels ?? 200_000_000;
    this.#maxVideoSeconds = options.maxVideoSeconds ?? 3 * 60 * 60;
    this.#transcodes = new Slots(options.videoTranscodes ?? 1);
    sharp.concurrency(1);
    sharp.cache(false);
  }

  async close() {
    await this.#exiftool.end();
  }

  /** Thumbnail and preview for a photo. `orientation` is the original's EXIF orientation. */
  async renderPhoto(
    input: string,
    out: string,
    opts: { name: string; orientation: number | null },
  ) {
    const source = await this.#decodablePhoto(input, out, opts);
    return Promise.all([
      this.#still(source.path, join(out, 'thumb.webp'), 'thumb', source.rotate),
      this.#still(source.path, join(out, 'preview.webp'), 'preview', source.rotate),
    ]);
  }

  /**
   * Just a grid thumbnail (Files, CLOUD-59): for a photo (RAW, HEIC… as for
   * Photos), a video (a frame from its start) or any still image (a rendered
   * document page). Written to `out/thumb.webp`.
   */
  async renderThumbnail(
    input: string,
    out: string,
    opts: { name: string; kind: 'photo' | 'video' | 'still' },
  ) {
    if (opts.kind === 'video') {
      const probe = await this.#probe(input);
      const at =
        probe.durationSec && probe.durationSec > 2 ? Math.min(1, probe.durationSec / 2) : 0;
      const frame = join(out, 'frame.png');
      await this.#run(
        this.#ffmpeg,
        [
          '-v',
          'error',
          '-ss',
          String(at),
          ...SAFE_INPUT,
          '-i',
          input,
          '-frames:v',
          '1',
          '-threads',
          String(this.#threads),
          '-y',
          frame,
        ],
        60_000,
      );
      return this.#still(frame, join(out, 'thumb.webp'), 'thumb', false);
    }
    if (opts.kind === 'still') return this.#still(input, join(out, 'thumb.webp'), 'thumb', true);
    const source = await this.#decodablePhoto(input, out, { name: opts.name, orientation: null });
    return this.#still(source.path, join(out, 'thumb.webp'), 'thumb', source.rotate);
  }

  /** Poster and thumbnail for a video, plus a playable MP4 when the original won't play in browsers. */
  /**
   * A video's poster and thumbnail, and (unless `playable: false`) its
   * streamable copy. The copy can take many minutes, so the worker makes it
   * separately with `renderPlayable`, on its own queue.
   */
  async renderVideo(input: string, out: string, options: { playable?: boolean } = {}) {
    const probe = await this.#probe(input);
    const at = probe.durationSec && probe.durationSec > 2 ? Math.min(1, probe.durationSec / 2) : 0;
    const frame = join(out, 'frame.png');
    await this.#run(
      this.#ffmpeg,
      [
        '-v',
        'error',
        '-ss',
        String(at),
        ...SAFE_INPUT,
        '-i',
        input,
        '-frames:v',
        '1',
        '-threads',
        String(this.#threads),
        '-y',
        frame,
      ],
      60_000,
    );
    const renditions: Rendition[] = await Promise.all([
      this.#still(frame, join(out, 'poster.webp'), 'poster', false),
      this.#still(frame, join(out, 'thumb.webp'), 'thumb', false),
    ]);
    if (options.playable !== false) {
      const playable = await this.renderPlayable(input, out, probe);
      if (playable) renditions.push(playable);
    }
    return { renditions, probe };
  }

  /** The streamable copy of a video, or null when the original streams as it is. */
  async renderPlayable(input: string, out: string, probe?: Probe): Promise<Rendition | null> {
    const known = probe ?? (await this.#probe(input));
    return this.#transcodes.run(() => this.#playable(input, out, known));
  }

  /** Something sharp can decode: the file itself, or an embedded/ffmpeg-made stand-in. */
  async #decodablePhoto(
    input: string,
    out: string,
    opts: { name: string; orientation: number | null },
  ) {
    // RAW: the camera's embedded preview is full-size and already demosaiced.
    // It isn't rotated, so the original's orientation applies.
    if (RAW.test(opts.name)) {
      const preview = await this.#embeddedPreview(input, out);
      if (preview) return { path: preview, rotate: opts.orientation };
    }
    if (!NEEDS_FALLBACK.test(opts.name) && (await this.#sharpCan(input)))
      return { path: input, rotate: true as const };
    // HEIC and anything else sharp can't read: try ffmpeg, then whatever preview the file carries.
    const viaFfmpeg = join(out, 'decoded.png');
    try {
      // Under a neutral name: by a .jpg/.tif/.bmp name ffmpeg would pick the
      // image2 (sequence) demuxer, which isn't allowed; this way the content
      // decides (jpeg_pipe, mov for HEIC…).
      const neutral = join(out, 'ffmpeg-input.photo');
      await link(input, neutral).catch(() => copyFile(input, neutral));
      await this.#run(
        this.#ffmpeg,
        ['-v', 'error', ...SAFE_INPUT, '-i', neutral, '-frames:v', '1', '-y', viaFfmpeg],
        120_000,
      );
      return { path: viaFfmpeg, rotate: opts.orientation };
    } catch {
      const preview = await this.#embeddedPreview(input, out);
      if (preview) return { path: preview, rotate: opts.orientation };
    }
    throw new RenderError(`No way to decode ${opts.name} for previews`);
  }

  async #sharpCan(input: string) {
    try {
      const m = await sharp(input, { limitInputPixels: this.#maxPixels }).metadata();
      return !!m.width && !!m.height;
    } catch {
      return false;
    }
  }

  /** The largest embedded JPEG (JpgFromRaw > PreviewImage > ThumbnailImage), or null. */
  async #embeddedPreview(input: string, out: string): Promise<string | null> {
    const attempts: [string, (src: string, dest: string) => Promise<void>][] = [
      ['jpgfromraw.jpg', (s, d) => this.#exiftool.extractJpgFromRaw(s, d)],
      ['preview.jpg', (s, d) => this.#exiftool.extractPreview(s, d)],
      ['thumbnail.jpg', (s, d) => this.#exiftool.extractThumbnail(s, d)],
    ];
    let best: { path: string; pixels: number } | null = null;
    for (const [name, extract] of attempts) {
      const dest = join(out, name);
      try {
        await extract(input, dest);
        const m = await sharp(dest).metadata();
        const pixels = (m.width ?? 0) * (m.height ?? 0);
        if (pixels > (best?.pixels ?? 0)) best = { path: dest, pixels };
      } catch {
        // That kind of preview isn't in this file.
      }
    }
    return best?.path ?? null;
  }

  /**
   * One still rendition. `rotate`: true = use the file's own EXIF orientation;
   * a number = apply that EXIF orientation (embedded previews and ffmpeg output
   * aren't rotated); false/null = leave as is.
   */
  async #still(
    input: string,
    output: string,
    kind: 'thumb' | 'preview' | 'poster',
    rotate: true | number | false | null,
  ) {
    const recipe = RECIPES[kind];
    let img = sharp(input, { limitInputPixels: this.#maxPixels, failOn: 'error' });
    if (rotate === true) img = img.rotate();
    else if (typeof rotate === 'number') img = applyOrientation(img, rotate);
    const info = await img
      .resize(recipe.size, recipe.size, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: recipe.quality, effort: 4 })
      .toFile(output);
    return {
      kind,
      recipe: recipe.version,
      path: output,
      mimeType: 'image/webp',
      width: info.width,
      height: info.height,
    } satisfies Rendition;
  }

  async #probe(input: string): Promise<Probe> {
    const { stdout } = await execFileAsync(
      this.#ffprobe,
      [
        '-v',
        'error',
        ...SAFE_INPUT,
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        input,
      ],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const data = JSON.parse(stdout) as {
      format?: {
        format_name?: string;
        duration?: string;
        bit_rate?: string;
        tags?: { major_brand?: string };
      };
      streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number }[];
    };
    const video = data.streams?.find((s) => s.codec_type === 'video');
    const audio = data.streams?.find((s) => s.codec_type === 'audio');
    const duration = Number.parseFloat(data.format?.duration ?? '');
    const bitrate = Number.parseInt(data.format?.bit_rate ?? '', 10);
    const container = data.format?.format_name ?? '';
    // The whitelist already stops these; refuse anything else by name too.
    if (!allowedContainer(container))
      throw new RenderError(`Not a supported media file (${container.slice(0, 40) || 'unknown'})`);
    return {
      container,
      brand: data.format?.tags?.major_brand?.trim() || null,
      videoCodec: video?.codec_name ?? null,
      audioCodec: audio?.codec_name ?? null,
      durationSec: Number.isFinite(duration) ? duration : null,
      width: video?.width ?? null,
      height: video?.height ?? null,
      bitrateKbps: Number.isFinite(bitrate) ? Math.round(bitrate / 1000) : null,
    };
  }

  /**
   * A streamable rendition, if needed. A light original in browser-friendly
   * codecs is played as it is (or just re-packaged, for H.264 in .mov); a heavy
   * one (over 1080p or ~12 Mbps) or one in other codecs (HEVC, ProRes…) is
   * transcoded to 1080p H.264/AAC capped near 8 Mbps, so it starts quickly and
   * doesn't stall away from home. Overlong videos are left for download only.
   */
  async #playable(input: string, out: string, probe: Probe): Promise<Rendition | null> {
    const codecsOk =
      probe.videoCodec !== null &&
      PLAYABLE_VIDEO.has(probe.videoCodec) &&
      (probe.audioCodec === null || PLAYABLE_AUDIO.has(probe.audioCodec));
    // QuickTime (.mov) shares the MP4 demuxer but not browser support: told apart
    // by its brand, never by the file's name.
    const mp4 = /(^|,)mp4(,|$)/.test(probe.container) && probe.brand !== 'qt';
    const webm = /webm/.test(probe.container);
    const recipe = RECIPES.video;
    const shortSide = Math.min(probe.width ?? 0, probe.height ?? 0);
    const heavy = shortSide > recipe.maxSide || (probe.bitrateKbps ?? 0) > recipe.streamableKbps;
    if (codecsOk && !heavy && (mp4 || webm)) return null; // the original streams everywhere
    if (probe.durationSec !== null && probe.durationSec > this.#maxVideoSeconds) return null;

    const output = join(out, 'video.mp4');
    const timeout = Math.max(5 * 60_000, (probe.durationSec ?? 600) * 3_000);
    if (codecsOk && !heavy) {
      await this.#run(
        this.#ffmpeg,
        [
          '-v',
          'error',
          ...SAFE_INPUT,
          '-i',
          input,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-c',
          'copy',
          '-movflags',
          '+faststart',
          '-y',
          output,
        ],
        timeout,
      );
    } else {
      await this.#run(
        this.#ffmpeg,
        [
          '-v',
          'error',
          ...SAFE_INPUT,
          '-i',
          input,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-vf',
          // The short side at most 1080 (portrait too), never enlarged, even sizes.
          `scale='if(gt(iw,ih),-2,min(${recipe.maxSide},iw))':'if(gt(iw,ih),min(${recipe.maxSide},ih),-2)'`,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          String(recipe.crf),
          '-maxrate',
          `${recipe.maxrateKbps}k`,
          '-bufsize',
          `${recipe.maxrateKbps * 2}k`,
          '-profile:v',
          'high',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          '-threads',
          String(this.#threads),
          '-y',
          output,
        ],
        timeout,
      );
    }
    const after = await this.#probe(output);
    if ((await stat(output)).size === 0) throw new RenderError('Video rendition came out empty');
    return {
      kind: 'video',
      recipe: recipe.version,
      path: output,
      mimeType: 'video/mp4',
      width: after.width,
      height: after.height,
    };
  }

  /** Runs a tool with a hard wall-clock limit (killed, not just signalled to stop). */
  #run(cmd: string, args: string[], timeoutMs: number) {
    return new Promise<void>((resolve, reject) => {
      const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (d: Buffer) => {
        if (stderr.length < 4000) stderr += d.toString();
      });
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else
          reject(
            new RenderError(
              signal === 'SIGKILL'
                ? `${cmd} took longer than ${Math.round(timeoutMs / 1000)}s and was stopped`
                : `${cmd} failed (${code}): ${stderr.trim().slice(0, 300)}`,
            ),
          );
      });
    });
  }
}

/** Applies an EXIF orientation (1–8) explicitly. */
function applyOrientation(img: Sharp, orientation: number) {
  switch (orientation) {
    case 2:
      return img.flop();
    case 3:
      return img.rotate(180);
    case 4:
      return img.flip();
    case 5:
      return img.rotate(90).flop();
    case 6:
      return img.rotate(90);
    case 7:
      return img.rotate(270).flop();
    case 8:
      return img.rotate(270);
    default:
      return img;
  }
}
