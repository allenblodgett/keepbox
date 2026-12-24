import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MetadataReader } from './metadata.ts';
import { buildXmp, hasSidecarFields, sidecarName } from './xmp.ts';

const reader = new MetadataReader();
const dir = mkdtempSync(join(tmpdir(), 'cloud-xmp-'));
afterAll(async () => {
  await reader.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('XMP sidecars', () => {
  it('round-trips through ExifTool: title, caption, rating, tags and people', async () => {
    const path = join(dir, 'out.xmp');
    writeFileSync(
      path,
      buildXmp({
        title: 'Dunes at dawn',
        description: 'First light <over> the "sea" & sand',
        rating: 4,
        tags: ['desert', 'sunrise'],
        people: ['Jordan Example'],
      }),
    );
    // Keepbox's own reader (ExifTool) brings the same fields back on import.
    const read = await reader.read(path);
    expect(read.title).toBe('Dunes at dawn');
    expect(read.description).toBe('First light <over> the "sea" & sand');
    expect(read.rating).toBe(4);
    expect(read.keywords).toEqual(['desert', 'sunrise', 'Jordan Example']);
  });

  it('leaves out what is empty, and names sidecars the Adobe way', () => {
    expect(hasSidecarFields({ title: null, rating: 0, tags: [] })).toBe(false);
    expect(hasSidecarFields({ rating: 2 })).toBe(true);
    const xml = buildXmp({ rating: 0, tags: [] });
    expect(xml).not.toContain('xmp:Rating');
    expect(xml).not.toContain('dc:subject');
    expect(sidecarName('2024/06/IMG_1234.CR3')).toBe('2024/06/IMG_1234.xmp');
    expect(sidecarName('notes')).toBe('notes.xmp');
  });
});
