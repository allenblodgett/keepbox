import { cosine } from './faces.ts';

/**
 * Grouping faces into people (CLOUD-44), with the rules ocis-gallery
 * proved in production:
 *
 * - Average linkage, never centroids: a face belongs with a person when its
 *   AVERAGE similarity to all of that person's faces is high enough.
 *   (Matching a group's mean vector chained 18 different people together.)
 * - Joining a person: ≥ 0.45, or ≥ 0.50 once the person is named.
 * - A new person needs at least 5 faces that group together, and is not
 *   formed when most of those faces would rather join someone who exists.
 * - Leftover faces join one at a time at ≥ 0.42, only if that beats the
 *   runner-up by 0.05.
 * - People's decisions always win: locked faces never move, and a face is
 *   never put with a person it was rejected from ("not them").
 *
 * Plus "Is this …?" suggestions (Lightroom-style): faces and unnamed groups
 * that look like a named person but fall short of joining automatically.
 */
export const GROUPING = {
  join: 0.45,
  joinNamed: 0.5,
  minNewPerson: 5,
  leftover: 0.42,
  leftoverMargin: 0.05,
  /** Below this, a face isn't worth asking about. */
  suggestFloor: 0.36,
  /** At most this many unassigned faces are clustered per run (pairwise cost). */
  maxClusterBatch: 3000,
} as const;

export interface GroupFace {
  id: string;
  personId: string | null;
  embedding: Float32Array;
  locked: boolean;
}

export interface GroupPerson {
  id: string;
  named: boolean;
  hidden: boolean;
}

export interface Regrouping {
  /** Unassigned faces that now belong to an existing person. */
  assign: { faceId: string; personId: string }[];
  /** New people, as the faces that form each one. */
  newPeople: string[][];
}

/** Comparisons (face × person) between pauses: roughly 10 ms of work. */
const PAUSE_EVERY = 50_000;

const rejectKey = (faceId: string, personId: string) => `${faceId}:${personId}`;

/**
 * A person's faces, summed. Embeddings are unit vectors, so a face's average
 * similarity to every one of a person's faces is its dot product with the sum,
 * divided by the count: exactly average linkage, in one pass instead of one
 * per face. (This is still no centroid match: the score is the same average.)
 */
interface Members {
  faces: GroupFace[];
  sum: Float64Array;
}

/** Each person's faces (hidden people included: they still keep their faces out of others). */
function membersByPerson(faces: GroupFace[]) {
  const members = new Map<string, Members>();
  for (const f of faces) {
    if (!f.personId) continue;
    let m = members.get(f.personId);
    if (!m) members.set(f.personId, (m = { faces: [], sum: new Float64Array(f.embedding.length) }));
    m.faces.push(f);
    for (let i = 0; i < f.embedding.length; i++) m.sum[i]! += f.embedding[i]!;
  }
  return members;
}

/** Average similarity of a face to every face of a person. */
function averageTo(face: GroupFace, members: Members) {
  return members.faces.length ? cosine(face.embedding, members.sum) / members.faces.length : -1;
}

/** Ranks the people a face could belong to, best first (skipping rejected pairings). */
function rank(face: GroupFace, members: Map<string, Members>, rejected: Set<string>) {
  const out: { personId: string; score: number }[] = [];
  for (const [personId, m] of members) {
    if (rejected.has(rejectKey(face.id, personId))) continue;
    out.push({ personId, score: averageTo(face, m) });
  }
  return out.sort((a, b) => b.score - a.score);
}

/** The best person for a face (as `rank(…)[0]`, without building and sorting the list). */
function bestOf(face: GroupFace, members: Map<string, Members>, rejected: Set<string>) {
  let best: { personId: string; score: number } | undefined;
  const check = rejected.size > 0;
  for (const [personId, m] of members) {
    if (check && rejected.has(rejectKey(face.id, personId))) continue;
    const score = averageTo(face, m);
    if (!best || score > best.score) best = { personId, score };
  }
  return best;
}

/**
 * Places unassigned faces: first into existing people, then into new
 * people formed by average-linkage clustering, then leftovers one at a time.
 * Assigned faces (auto or confirmed) are never moved here.
 */
export function regroup(
  faces: GroupFace[],
  people: GroupPerson[],
  rejections: Iterable<[string, string]>,
): Regrouping {
  const rejected = new Set([...rejections].map(([f, p]) => rejectKey(f, p)));
  const named = new Map(people.map((p) => [p.id, p.named]));
  const members = membersByPerson(faces);
  const assign: Regrouping['assign'] = [];

  // 1. Join existing people.
  let pending: GroupFace[] = [];
  for (const face of faces) {
    if (face.personId) continue;
    const best = bestOf(face, members, rejected);
    const needed = best && named.get(best.personId) ? GROUPING.joinNamed : GROUPING.join;
    if (best && best.score >= needed) assign.push({ faceId: face.id, personId: best.personId });
    else pending.push(face);
  }

  // 2. New people: average-linkage clustering of what's left.
  pending = pending.slice(0, GROUPING.maxClusterBatch);
  const clusters = averageLinkage(pending, GROUPING.join);
  const newPeople: string[][] = [];
  const grouped = new Set<string>();
  for (const cluster of clusters) {
    if (cluster.length < GROUPING.minNewPerson) continue;
    // Don't form a person out of faces that mostly belong to someone who exists.
    const preferExisting = cluster.filter(
      (f) => (bestOf(f, members, rejected)?.score ?? -1) >= GROUPING.leftover,
    ).length;
    if (preferExisting > cluster.length / 2) continue;
    newPeople.push(cluster.map((f) => f.id));
    for (const f of cluster) grouped.add(f.id);
  }

  // 3. Leftovers, one at a time, only with a clear winner.
  for (const face of pending) {
    if (grouped.has(face.id)) continue;
    const [best, second] = rank(face, members, rejected);
    if (
      best &&
      best.score >= GROUPING.leftover &&
      best.score - (second?.score ?? -1) >= GROUPING.leftoverMargin
    ) {
      assign.push({ faceId: face.id, personId: best.personId });
    }
  }
  return { assign, newPeople };
}

/**
 * Agglomerative clustering with average linkage: repeatedly merge the two
 * clusters whose average pairwise similarity is highest, while it is at
 * least `threshold`. O(n²) memory, so callers bound n.
 */
export function averageLinkage(items: GroupFace[], threshold: number): GroupFace[][] {
  const n = items.length;
  if (n === 0) return [];
  // sum[i][j]: total similarity between clusters i and j; size[i]: faces in cluster i.
  const sum = Array.from({ length: n }, () => new Float64Array(n));
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++)
      sum[i]![j] = sum[j]![i] = cosine(items[i]!.embedding, items[j]!.embedding);
  const size = new Array<number>(n).fill(1);
  const members: number[][] = items.map((_, i) => [i]);
  const alive = new Set(items.map((_, i) => i));
  for (;;) {
    let best = -Infinity;
    let bi = -1;
    let bj = -1;
    for (const i of alive)
      for (const j of alive) {
        if (j <= i) continue;
        const avg = sum[i]![j]! / (size[i]! * size[j]!);
        if (avg > best) [best, bi, bj] = [avg, i, j];
      }
    if (bi < 0 || best < threshold) break;
    // Merge j into i.
    for (const k of alive) {
      if (k === bi || k === bj) continue;
      sum[bi]![k] = sum[k]![bi] = sum[bi]![k]! + sum[bj]![k]!;
    }
    size[bi] = size[bi]! + size[bj]!;
    members[bi] = [...members[bi]!, ...members[bj]!];
    alive.delete(bj);
  }
  return [...alive].map((i) => members[i]!.map((m) => items[m]!));
}

export type Suggestion =
  | { kind: 'face'; faceId: string; personId: string; score: number }
  | { kind: 'person'; fromPersonId: string; personId: string; score: number };

/**
 * "Is this Jordan?": faces not in any person, and unnamed people, whose best
 * match is a named person they resemble but didn't join automatically.
 * Strongest first. Rejected pairings are never suggested again.
 * A big library is a lot of arithmetic, so it pauses now and then to let the
 * server answer other requests meanwhile.
 */
export async function suggestions(
  faces: GroupFace[],
  people: GroupPerson[],
  rejections: Iterable<[string, string]>,
  limit = 50,
): Promise<Suggestion[]> {
  const rejected = new Set([...rejections].map(([f, p]) => rejectKey(f, p)));
  const namedIds = new Set(people.filter((p) => p.named && !p.hidden).map((p) => p.id));
  const members = membersByPerson(faces);
  const namedMembers = new Map([...members].filter(([id]) => namedIds.has(id)));
  const out: Suggestion[] = [];

  let work = 0;
  const pause = async (cost: number) => {
    work += cost;
    if (work < PAUSE_EVERY) return;
    work = 0;
    await new Promise((resolve) => setImmediate(resolve));
  };

  for (const face of faces) {
    if (face.personId) continue;
    await pause(namedMembers.size);
    const best = bestOf(face, namedMembers, rejected);
    if (best && best.score >= GROUPING.suggestFloor && best.score < GROUPING.joinNamed) {
      out.push({ kind: 'face', faceId: face.id, personId: best.personId, score: best.score });
    }
  }

  // Unnamed groups that resemble a named person: average linkage between the two groups.
  for (const p of people) {
    if (p.named || p.hidden) continue;
    const group = members.get(p.id);
    if (!group?.faces.length) continue;
    const mine = group.faces;
    await pause(namedMembers.size);
    let bestId: string | null = null;
    let bestScore = -1;
    for (const [personId, theirs] of namedMembers) {
      // A group whose faces were all rejected from that person isn't suggested.
      if (mine.every((f) => rejected.has(rejectKey(f.id, personId)))) continue;
      // Average over every pair = (sum of mine) · (sum of theirs) / pairs.
      const score = cosine(group.sum, theirs.sum) / (mine.length * theirs.faces.length);
      if (score > bestScore) [bestScore, bestId] = [score, personId];
    }
    if (bestId && bestScore >= GROUPING.suggestFloor) {
      out.push({ kind: 'person', fromPersonId: p.id, personId: bestId, score: bestScore });
    }
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}
