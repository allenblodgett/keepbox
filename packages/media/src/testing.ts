import { execFile } from 'node:child_process';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ExifTool } from 'exiftool-vendored';
import sharp from 'sharp';

const run = promisify(execFile);

/**
 * Generates media fixtures with known metadata at test time (CLOUD-23), so
 * no binary samples live in the repository. Needs ffmpeg for the video
 * fixture (brew install ffmpeg); `video` is null without it.
 */
export async function makeMediaFixtures() {
  const dir = await mkdtemp(join(tmpdir(), 'cloud-media-fixtures-'));
  const et = new ExifTool({ maxProcs: 1 });
  const write = (path: string, tags: Record<string, unknown>) =>
    et.write(path, tags, { writeArgs: ['-overwrite_original'] });

  // A camera JPEG with EXIF, IPTC and XMP, taken in portrait (orientation 6).
  const tagged = join(dir, 'IMG_0704.jpg');
  await sharp({ create: { width: 64, height: 48, channels: 3, background: '#2a7a6a' } })
    .jpeg()
    .toFile(tagged);
  await write(tagged, {
    DateTimeOriginal: '2024:07:04 18:30:12',
    OffsetTimeOriginal: '-06:00',
    SubSecTimeOriginal: '250',
    Make: 'Canon',
    Model: 'Canon EOS R6',
    LensModel: 'RF24-105mm F4 L IS USM',
    ISO: 400,
    FNumber: 5.6,
    ExposureTime: '1/250',
    FocalLength: 50,
    GPSLatitude: 40.015,
    GPSLatitudeRef: 'N',
    GPSLongitude: -105.2705,
    GPSLongitudeRef: 'W',
    GPSAltitude: 1655,
    Rating: 4,
    Keywords: ['Boulder', 'Fireworks'],
    ObjectName: 'Fourth of July',
    'Caption-Abstract': 'Over the Flatirons',
    Copyright: '© Test Photographer',
  });
  // Numeric write: orientation 6 is "Rotate 90 CW".
  await et.write(tagged, { Orientation: 6 }, { writeArgs: ['-overwrite_original', '-n'] });

  // A screenshot-like PNG with no metadata at all.
  const plain = join(dir, 'screenshot.png');
  await sharp({ create: { width: 30, height: 20, channels: 4, background: '#ffffff' } })
    .png()
    .toFile(plain);

  // A minimal DNG (Adobe's open RAW format is TIFF-based): a TIFF marked with
  // DNGVersion, camera details and an embedded JPEG preview, like real RAWs.
  const tif = join(dir, 'raw.tif');
  await sharp({ create: { width: 80, height: 60, channels: 3, background: '#7a4a2a' } })
    .tiff()
    .toFile(tif);
  const raw = join(dir, 'DSC_1234.dng');
  await rename(tif, raw);
  const preview = join(dir, 'preview.jpg');
  await sharp({ create: { width: 40, height: 30, channels: 3, background: '#7a4a2a' } })
    .jpeg()
    .toFile(preview);
  await write(raw, {
    DNGVersion: '1.4.0.0',
    Make: 'NIKON CORPORATION',
    Model: 'NIKON Z 6_2',
    DateTimeOriginal: '2023:10:12 07:15:00',
    ISO: 100,
    FNumber: 8,
    ExposureTime: '1/125',
    FocalLength: 35,
  });
  await et.write(raw, {}, { writeArgs: ['-overwrite_original', `-PreviewImage<=${preview}`] });

  // A Lightroom-style XMP sidecar for the RAW, with the photographer's edits.
  const sidecar = join(dir, 'DSC_1234.xmp');
  await writeFile(
    sidecar,
    `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:lr="http://ns.adobe.com/lightroom/1.0/"
    xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
    xmp:Rating="5"
    photoshop:City="Moab"
    photoshop:Country="United States">
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Delicate Arch at dawn</rdf:li></rdf:Alt></dc:title>
   <dc:subject><rdf:Bag><rdf:li>Arches</rdf:li><rdf:li>Sunrise</rdf:li></rdf:Bag></dc:subject>
   <lr:hierarchicalSubject><rdf:Bag><rdf:li>Places|Utah|Moab</rdf:li></rdf:Bag></lr:hierarchicalSubject>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`,
  );

  // A one-second phone-style video with a creation time and location.
  let video: string | null = join(dir, 'clip.mp4');
  try {
    await run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=160x90:rate=10',
      '-t',
      '1',
      '-pix_fmt',
      'yuv420p',
      '-metadata',
      'creation_time=2023-08-01T12:00:00Z',
      '-metadata',
      'location=+38.7331-109.5925/',
      '-movflags',
      '+use_metadata_tags',
      video,
    ]);
  } catch {
    video = null;
  }

  // An iPhone-style .mov (H.264 + AAC: only needs re-packaging) and an old
  // camcorder-style .avi (MPEG-4 Part 2: needs transcoding).
  let mov: string | null = join(dir, 'IMG_5678.mov');
  let avi: string | null = join(dir, 'MVI_0042.avi');
  try {
    await run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=320x240:rate=10',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-t',
      '1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      mov,
    ]);
    await run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=320x240:rate=10',
      '-t',
      '1',
      '-c:v',
      'mpeg4',
      avi,
    ]);
  } catch {
    mov = null;
    avi = null;
  }

  await et.end();
  return {
    dir,
    tagged,
    plain,
    raw,
    sidecar,
    video,
    mov,
    avi,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
