import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { fingerprint, hamming, pairKey, similarGroups } from './similar.ts';

/** A test picture: soft shapes on a gradient (deterministic per seed). */
async function picture(seed: number, width = 800, height = 600) {
  const shapes = Array.from({ length: 6 }, (_, i) => {
    const r = (seed * 97 + i * 31) % 255;
    return `<circle cx="${((seed * 53 + i * 131) % 90) + 5}%" cy="${((seed * 29 + i * 71) % 80) + 10}%" r="${8 + ((seed + i * 7) % 12)}%" fill="rgb(${r},${(r * 3) % 255},${(r * 7) % 255})"/>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <defs><linearGradient id="g"><stop offset="0" stop-color="#${((seed * 1234567) % 0xffffff).toString(16).padStart(6, '0')}"/><stop offset="1" stop-color="#fff"/></linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#g)"/>${shapes}</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
}

describe('near-duplicate fingerprints', () => {
  it('sees resized, recompressed and slightly brightened copies as the same picture', async () => {
    const original = await picture(1);
    const base = await fingerprint(original);
    const smaller = await fingerprint(
      await sharp(original).resize(320).jpeg({ quality: 60 }).toBuffer(),
    );
    const brighter = await fingerprint(
      await sharp(original).modulate({ brightness: 1.08 }).toBuffer(),
    );
    const png = await fingerprint(await sharp(original).png().toBuffer());
    for (const copy of [smaller, brighter, png]) expect(hamming(base, copy)).toBeLessThanOrEqual(4);

    const others = await Promise.all([2, 3, 4, 5].map(async (s) => fingerprint(await picture(s))));
    for (const other of others) expect(hamming(base, other)).toBeGreaterThan(12);
  });

  it('groups duplicates, never chains drifting pictures, and respects “not duplicates”', () => {
    const fp = (bits: string) => BigInt.asIntN(64, BigInt(`0b${bits.padStart(64, '0')}`));
    const zeros = '0'.repeat(64);
    const flip = (n: number, at = 0) => zeros.slice(0, at) + '1'.repeat(n) + zeros.slice(at + n);
    const items = [
      { id: 'a', fingerprint: fp(zeros) },
      { id: 'a2', fingerprint: fp(flip(2)) },
      { id: 'a3', fingerprint: fp(flip(3, 10)) },
      // A drift: 5 bits from a, then 10 from a — the far end isn't pulled in.
      { id: 'far', fingerprint: fp(flip(5, 30) + '') },
      { id: 'farther', fingerprint: fp(flip(10, 30)) },
      { id: 'other', fingerprint: fp('1'.repeat(64)) },
    ];
    const groups = similarGroups(items);
    const withA = groups.find((g) => g.includes('a'))!;
    expect(withA).toEqual(expect.arrayContaining(['a', 'a2', 'a3']));
    expect(withA).not.toContain('farther');
    expect(groups.flat()).not.toContain('other');

    const dismissed = new Set([pairKey('a', 'a2'), pairKey('a2', 'a3')]);
    const after = similarGroups(items.slice(0, 3), { notDuplicates: dismissed });
    expect(after).toEqual([['a', 'a3']]);
  });

  it('handles a large library quickly', () => {
    const items = Array.from({ length: 50_000 }, (_, i) => ({
      id: `p${i}`,
      fingerprint: BigInt.asIntN(64, BigInt(i) * 0x9e3779b97f4a7c15n),
    }));
    const t = performance.now();
    similarGroups(items);
    expect(performance.now() - t).toBeLessThan(5_000);
  });
});
