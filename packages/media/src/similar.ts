import sharp from 'sharp';

/**
 * Near-duplicate detection (CLOUD-26). Each picture gets a 64-bit dHash of
 * its thumbnail: shrunk to 9×8 grey pixels, one bit per "is this pixel
 * brighter than the next one". Resized, recompressed or lightly edited
 * copies differ in only a few bits; different pictures in about half.
 */
export async function fingerprint(input: string | Buffer): Promise<bigint> {
  const px = await sharp(input, { failOn: 'none' })
    .rotate()
    .grayscale()
    .resize(9, 8, { fit: 'fill', kernel: 'lanczos3' })
    .raw()
    .toBuffer();
  let bits = 0n;
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++)
      bits = (bits << 1n) | (px[y * 9 + x]! > px[y * 9 + x + 1]! ? 1n : 0n);
  return BigInt.asIntN(64, bits); // stored in a signed bigint column
}

export function hamming(a: bigint, b: bigint): number {
  let x = BigInt.asUintN(64, a ^ b);
  let n = 0;
  while (x) {
    x &= x - 1n;
    n++;
  }
  return n;
}

const popcount32 = (v: number) => {
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
};

/** At most this many differing bits counts as "the same picture". */
export const SIMILAR_BITS = 6;

/** Pair key, smaller id first (as stored in media.not_duplicates). */
export const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/**
 * Groups of near-identical pictures. Candidates are found by bucketing on
 * each of the 8 bytes (two hashes within 7 bits share at least one byte
 * exactly), so a large library isn't compared pair by pair. Groups are
 * formed around the picture with the most matches, and every member is
 * within the limit of that picture, so a slow drift (a burst of shots)
 * doesn't chain unrelated pictures together. Dismissed pairs never match.
 */
export function similarGroups(
  items: { id: string; fingerprint: bigint }[],
  options: { maxBits?: number; notDuplicates?: Set<string> } = {},
): string[][] {
  const maxBits = options.maxBits ?? SIMILAR_BITS;
  const dismissed = options.notDuplicates ?? new Set<string>();
  const neighbours = new Map<number, Set<number>>();
  // 64-bit maths on BigInt is slow; compare as two 32-bit halves instead.
  const hi = new Uint32Array(items.length);
  const lo = new Uint32Array(items.length);
  const buckets = new Map<number, number[]>();
  items.forEach((it, i) => {
    const u = BigInt.asUintN(64, it.fingerprint);
    hi[i] = Number(u >> 32n);
    lo[i] = Number(u & 0xffffffffn);
    for (let b = 0; b < 8; b++) {
      const byte = ((b < 4 ? lo[i] : hi[i]) >>> ((b % 4) * 8)) & 0xff;
      const key = b * 256 + byte;
      const list = buckets.get(key);
      if (list) list.push(i);
      else buckets.set(key, [i]);
    }
  });
  for (const list of buckets.values()) {
    if (list.length < 2 || list.length > 5000) continue; // a degenerate bucket (blank frames)
    for (let x = 0; x < list.length; x++)
      for (let y = x + 1; y < list.length; y++) {
        const i = list[x]!;
        const j = list[y]!;
        if (popcount32(hi[i]! ^ hi[j]!) + popcount32(lo[i]! ^ lo[j]!) > maxBits) continue;
        if (dismissed.has(pairKey(items[i]!.id, items[j]!.id))) continue;
        (neighbours.get(i) ?? neighbours.set(i, new Set()).get(i)!).add(j);
        (neighbours.get(j) ?? neighbours.set(j, new Set()).get(j)!).add(i);
      }
  }
  const taken = new Set<number>();
  const groups: string[][] = [];
  const seeds = [...neighbours.keys()].sort(
    (a, b) => neighbours.get(b)!.size - neighbours.get(a)!.size || a - b,
  );
  for (const seed of seeds) {
    if (taken.has(seed)) continue;
    const members = [seed, ...[...neighbours.get(seed)!].filter((n) => !taken.has(n))];
    if (members.length < 2) continue;
    for (const m of members) taken.add(m);
    groups.push(members.map((m) => items[m]!.id));
  }
  return groups;
}
