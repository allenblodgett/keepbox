import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mediaKind, mergeSidecar, MetadataReader } from './metadata.ts';
import { makeMediaFixtures } from './testing.ts';

let fx: Awaited<ReturnType<typeof makeMediaFixtures>>;
let reader: MetadataReader;

beforeAll(async () => {
  fx = await makeMediaFixtures();
  reader = new MetadataReader();
}, 60_000);
afterAll(async () => {
  await reader.close();
  await fx.cleanup();
});

describe('metadata extraction (fixtures)', () => {
  it('reads a camera JPEG: exact capture instant, camera, exposure, GPS, place and orientation', async () => {
    const m = await reader.read(fx.tagged);
    expect(m.takenAt?.toISOString()).toBe('2024-07-05T00:30:12.250Z'); // 18:30:12.25 at -06:00
    expect(m.takenTz).toBe('-06:00');
    expect(m).toMatchObject({
      mimeType: 'image/jpeg',
      kind: 'photo',
      cameraMake: 'Canon',
      cameraModel: 'Canon EOS R6',
      lensModel: 'RF24-105mm F4 L IS USM',
      iso: 400,
      fNumber: 5.6,
      exposureTime: '1/250',
      focalLength: 50,
      orientation: 6,
      // Stored 64×48, displayed rotated: 48 wide, 64 tall.
      width: 48,
      height: 64,
      rating: 4,
      title: 'Fourth of July',
      description: 'Over the Flatirons',
      // Offline reverse geocoding from GPS.
      city: 'Boulder',
      country: 'United States',
    });
    expect(m.latitude).toBeCloseTo(40.015, 4);
    expect(m.longitude).toBeCloseTo(-105.2705, 4);
    expect(m.altitude).toBeCloseTo(1655, 0);
    expect(m.keywords).toEqual(['Boulder', 'Fireworks']);
    expect(m.extra.Copyright).toBe('© Test Photographer');
  });

  it('copes with a file that has no metadata at all', async () => {
    const m = await reader.read(fx.plain);
    expect(m).toMatchObject({
      kind: 'photo',
      takenAt: null,
      latitude: null,
      width: 30,
      height: 20,
      keywords: [],
    });
  });

  it('reads RAW (DNG): camera and date, with no time zone recorded', async () => {
    const m = await reader.read(fx.raw);
    expect(m.mimeType).toBe('image/x-adobe-dng');
    expect(m).toMatchObject({
      kind: 'photo',
      cameraMake: 'NIKON CORPORATION',
      cameraModel: 'NIKON Z 6_2',
      iso: 100,
      fNumber: 8,
    });
    // No offset: the wall-clock time is kept as-is.
    expect(m.takenAt?.toISOString()).toBe('2023-10-12T07:15:00.000Z');
    expect(m.takenTz).toBeNull();
  });

  it('lets an XMP sidecar’s edits win over what the RAW says', async () => {
    const merged = mergeSidecar(await reader.read(fx.raw), await reader.read(fx.sidecar));
    expect(merged).toMatchObject({
      title: 'Delicate Arch at dawn',
      rating: 5,
      city: 'Moab',
      cameraModel: 'NIKON Z 6_2', // camera facts still come from the file
    });
    expect(merged.keywords).toEqual(expect.arrayContaining(['Arches', 'Sunrise', 'Moab']));
  });

  it('reads video: duration, size, UTC creation time and location', async (ctx) => {
    if (!fx.video) ctx.skip();
    const m = await reader.read(fx.video!);
    expect(m).toMatchObject({
      kind: 'video',
      mimeType: 'video/mp4',
      width: 160,
      height: 90,
      durationMs: 1000,
    });
    expect(m.takenAt?.toISOString()).toBe('2023-08-01T12:00:00.000Z');
    expect(m.latitude).toBeCloseTo(38.7331, 3);
    expect(m.longitude).toBeCloseTo(-109.5925, 3);
  });

  it('recognises RAW and video by extension when the browser sends no useful type', () => {
    expect(mediaKind('application/octet-stream', 'IMG_0001.CR3')).toBe('photo');
    expect(mediaKind(null, 'clip.MOV')).toBe('video');
    expect(mediaKind('image/heic', 'x')).toBe('photo');
    expect(mediaKind('application/pdf', 'scan.pdf')).toBeNull();
  });
});
