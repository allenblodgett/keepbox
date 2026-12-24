import { describe, expect, it } from 'vitest';
import { cosine } from './faces.ts';
import {
  averageLinkage,
  GROUPING,
  regroup,
  suggestions,
  type GroupFace,
  type GroupPerson,
} from './grouping.ts';

/** Deterministic pseudo-random numbers, so the tests never flake. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const gauss = (r: () => number) =>
  Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
const unit = (v: Float32Array) => {
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};

/** A synthetic person: faces scattered around one direction (within-person similarity ≈ 0.6). */
function person(seed: number) {
  const r = rng(seed);
  const base = unit(Float32Array.from({ length: 128 }, () => gauss(r)));
  return (faceSeed: number, noise = 0.85) => {
    const q = rng(seed * 1000 + faceSeed);
    return unit(Float32Array.from(base, (b) => b + (noise / Math.sqrt(128)) * gauss(q)));
  };
}

let next = 0;
const face = (
  embedding: Float32Array,
  personId: string | null = null,
  locked = false,
): GroupFace => ({
  id: `f${++next}`,
  personId,
  embedding,
  locked,
});

describe('face grouping', () => {
  const alice = person(1);
  const bob = person(2);
  const carol = person(3);

  it('has realistic synthetic data: similar within a person, unrelated between people', () => {
    expect(cosine(alice(1), alice(2))).toBeGreaterThan(0.5);
    expect(Math.abs(cosine(alice(1), bob(1)))).toBeLessThan(0.3);
  });

  it('forms new people from enough similar faces, and not from too few', () => {
    const faces = [
      ...Array.from({ length: 6 }, (_, i) => face(alice(i))),
      ...Array.from({ length: 7 }, (_, i) => face(bob(i))),
      ...Array.from({ length: 3 }, (_, i) => face(carol(i))), // too few for a person
    ];
    const { newPeople, assign } = regroup(faces, [], []);
    expect(assign).toEqual([]);
    expect(newPeople.map((g) => g.length).sort()).toEqual([6, 7]);
    // Each group is one person only.
    for (const g of newPeople) {
      const ids = new Set(g);
      const fromAlice = faces.slice(0, 6).filter((f) => ids.has(f.id)).length;
      expect([0, g.length]).toContain(fromAlice);
    }
  });

  it('puts new faces with the person they resemble, with a higher bar for named people', () => {
    const existing = Array.from({ length: 6 }, (_, i) => face(alice(i), 'p-alice'));
    const people: GroupPerson[] = [{ id: 'p-alice', named: true, hidden: false }];
    const newcomer = face(alice(99));
    const stranger = face(bob(99));
    const { assign } = regroup([...existing, newcomer, stranger], people, []);
    expect(assign).toEqual([{ faceId: newcomer.id, personId: 'p-alice' }]);
  });

  it('never puts a face back with a person it was rejected from', () => {
    const existing = Array.from({ length: 6 }, (_, i) => face(alice(i), 'p-alice'));
    const newcomer = face(alice(50));
    const { assign } = regroup(
      [...existing, newcomer],
      [{ id: 'p-alice', named: false, hidden: false }],
      [[newcomer.id, 'p-alice']],
    );
    expect(assign).toEqual([]);
  });

  it('does not chain different people together (average linkage, not centroids)', () => {
    // A "bridge" of faces drifting from Alice to Bob: centroid matching would swallow both.
    const bridge = Array.from({ length: 12 }, (_, i) => {
      const t = i / 11;
      return face(unit(Float32Array.from(alice(i), (a, k) => (1 - t) * a + t * bob(i)[k]!)));
    });
    const clusters = averageLinkage(bridge, GROUPING.join);
    // The two ends never land in the same cluster.
    const first = clusters.find((c) => c.includes(bridge[0]!))!;
    expect(first).not.toContain(bridge[11]);
  });

  it('suggests “Is this …?” for faces and unnamed groups that resemble a named person', async () => {
    const named = Array.from({ length: 6 }, (_, i) => face(alice(i), 'p-alice'));
    // A noisier Alice face: similar, but under the bar for joining a named person.
    const maybe = face(alice(77, 1.6));
    const sim = named.reduce((s, f) => s + cosine(f.embedding, maybe.embedding), 0) / named.length;
    expect(sim).toBeGreaterThanOrEqual(GROUPING.suggestFloor);
    expect(sim).toBeLessThan(GROUPING.joinNamed);
    const unnamedAliceGroup = Array.from({ length: 5 }, (_, i) =>
      face(alice(200 + i, 1.4), 'p-unnamed'),
    );
    const people: GroupPerson[] = [
      { id: 'p-alice', named: true, hidden: false },
      { id: 'p-unnamed', named: false, hidden: false },
    ];
    const s = await suggestions([...named, maybe, ...unnamedAliceGroup, face(bob(1))], people, []);
    expect(s).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'face', faceId: maybe.id, personId: 'p-alice' }),
        expect.objectContaining({ kind: 'person', fromPersonId: 'p-unnamed', personId: 'p-alice' }),
      ]),
    );
    // Bob's face is nothing like Alice: no suggestion. A "no" is remembered.
    expect(s.some((x) => x.kind === 'face' && x.faceId !== maybe.id)).toBe(false);
    expect(await suggestions([...named, maybe], people, [[maybe.id, 'p-alice']])).toEqual([]);
  });

  it('answers suggestions for a big library quickly, letting other requests in meanwhile', async () => {
    // 100k faces, 20k of them across 30 named people (once took minutes and froze the server).
    const people: GroupPerson[] = Array.from({ length: 30 }, (_, i) => ({
      id: `p${i}`,
      named: true,
      hidden: false,
    }));
    const faces = Array.from({ length: 100_000 }, (_, i) =>
      face(alice(i, 3), i < 20_000 ? `p${i % 30}` : null),
    );
    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    const started = performance.now();
    await suggestions(faces, people, []);
    clearInterval(timer);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(ticks).toBeGreaterThan(5);
  });

  it('clusters a few thousand faces in reasonable time', () => {
    const people = Array.from({ length: 40 }, (_, i) => person(100 + i));
    const faces = Array.from({ length: 1200 }, (_, i) => face(people[i % 40]!(i)));
    const t = performance.now();
    const { newPeople } = regroup(faces, [], []);
    expect(performance.now() - t).toBeLessThan(20_000);
    expect(newPeople.length).toBeGreaterThanOrEqual(35);
  });
});
