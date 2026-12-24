import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { AuthzError, createTeamSpace, setSpaceMember } from '@keepbox/authz';
import {
  createDb,
  getOrCreateInstance,
  schema,
  withPrincipal,
  withSystem,
  type DbHandle,
} from '@keepbox/db';
import { StoragePools } from '@keepbox/files';
import { LocalBlobStore, newBlobKey } from '@keepbox/storage';
import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { applyRegroup, MediaLibrary, People } from './index.ts';

let h: DbHandle;
let root: string;
let blobs: LocalBlobStore;
let people: People;
let lib: MediaLibrary;

// ---- synthetic faces: each "person" is a direction in 128-d space -------------
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const gauss = (r: () => number) =>
  Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
const unit = (v: number[]) => {
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};
function looks(seed: number) {
  const r = rng(seed);
  const base = unit(Array.from({ length: 128 }, () => gauss(r)));
  return (n: number, noise = 0.85) => {
    const q = rng(seed * 1000 + n);
    return unit(base.map((b) => b + (noise / Math.sqrt(128)) * gauss(q)));
  };
}

interface User {
  id: string;
  space: string;
}

async function user(name: string): Promise<User> {
  return withSystem(h.db, async (tx) => {
    const [u] = await tx
      .insert(schema.users)
      .values({ email: `${name}+${randomUUID().slice(0, 8)}@example.test`, displayName: name })
      .returning();
    const [s] = await tx
      .insert(schema.spaces)
      .values({ kind: 'personal', name, ownerUserId: u!.id })
      .returning();
    await tx
      .insert(schema.spaceMembers)
      .values({ spaceId: s!.id, principalType: 'user', principalId: u!.id, role: 'owner' });
    return { id: u!.id, space: s!.id };
  });
}

/** A team library owned by `owner`, shared with someone else at `role`. */
async function teamWith(owner: User, other: User, role: 'viewer' | 'editor'): Promise<User> {
  const space = await withPrincipal(h.db, owner.id, async (tx) => {
    const id = await createTeamSpace(tx, `team ${randomUUID().slice(0, 6)}`);
    await setSpaceMember(tx, id, { type: 'user', id: other.id }, role);
    return id;
  });
  return { id: owner.id, space };
}

/** A photo with a real preview (so face crops work), plus faces as the worker records them. */
async function photoWithFaces(spaceId: string, embeddings: number[][]) {
  const preview = await sharp({
    create: { width: 400, height: 300, channels: 3, background: '#808080' },
  })
    .webp()
    .toBuffer();
  const key = newBlobKey();
  const put = await blobs.put(key, Readable.from([preview]));
  const sha256 = createHash('sha256').update(preview).digest('hex');
  return withSystem(h.db, async (tx) => {
    await tx.insert(schema.blobs).values({ key, sizeBytes: preview.length, sha256 });
    const [a] = await tx
      .insert(schema.assets)
      // Its own fingerprint: the library keeps one copy of identical pictures.
      .values({
        spaceId,
        kind: 'photo',
        blobKey: key,
        sizeBytes: preview.length,
        sha256: createHash('sha256').update(randomUUID()).digest('hex'),
        mimeType: 'image/webp',
        facesAt: new Date(),
      })
      .returning();
    await tx.insert(schema.derivatives).values({
      assetId: a!.id,
      kind: 'preview',
      recipe: 1,
      storagePool: 'default',
      blobKey: key,
      mimeType: 'image/webp',
      width: 400,
      height: 300,
      sizeBytes: put.size,
      sha256,
    });
    const faces = embeddings.length
      ? await tx
          .insert(schema.faces)
          .values(
            embeddings.map((embedding, i) => ({
              assetId: a!.id,
              spaceId,
              boxX: 0.1 + i * 0.3,
              boxY: 0.2,
              boxW: 0.2,
              boxH: 0.3,
              landmarks: [],
              score: 0.95,
              embedding,
            })),
          )
          .returning({ id: schema.faces.id })
      : [];
    return { assetId: a!.id, faceIds: faces.map((f) => f.id) };
  });
}

const regroupNow = (spaceId: string) => withSystem(h.db, (tx) => applyRegroup(tx, spaceId));
const kind = async (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof AuthzError ? e.kind : String(e)),
  );
const outbox = (type: string, spaceId: string) =>
  withSystem(
    h.db,
    async (tx) =>
      (
        await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from events.outbox where type = ${type} and payload->>'spaceId' = ${spaceId}`,
        )
      )[0]!.n,
  );

beforeAll(async () => {
  h = createDb(inject('databaseUrl'));
  root = mkdtempSync(join(tmpdir(), 'cloud-people-'));
  blobs = new LocalBlobStore(root);
  const pools = new StoragePools(h.db, blobs);
  people = new People(h.db, pools);
  lib = new MediaLibrary(h.db, pools);
  await withSystem(h.db, (tx) => getOrCreateInstance(tx, 'test'));
  await withSystem(h.db, (tx) => tx.update(schema.instance).set({ facesEnabled: true }));
});
afterAll(async () => {
  await h.close();
  rmSync(root, { recursive: true, force: true });
});

describe('people (face recognition)', () => {
  it('is off until a library owner turns it on; editors can’t, and turning it on scans the library', async () => {
    const helper = await user('helper');
    const me = await teamWith(await user('owner'), helper, 'editor');
    expect(await people.settings(me.id, me.space)).toMatchObject({
      allowed: true,
      enabled: false,
      canChange: true,
    });
    expect(await kind(people.setEnabled(helper.id, me.space, true))).toBe('forbidden');
    await people.setEnabled(me.id, me.space, true);
    expect((await people.settings(me.id, me.space)).enabled).toBe(true);
    expect(await outbox('media.faces.scan@v1', me.space)).toBe(1);
  });

  it('groups faces into people, names them, filters the timeline, and asks “Is this …?”', async () => {
    const me = await user('grouping');
    await people.setEnabled(me.id, me.space, true);
    const jordan = looks(11);
    const sam = looks(12);
    const shots = [];
    for (let i = 0; i < 6; i++) shots.push(await photoWithFaces(me.space, [jordan(i), sam(i)]));
    await photoWithFaces(me.space, [sam(50)]);

    const first = await regroupNow(me.space);
    expect(first.newPeople).toBe(2);
    const found = await people.list(me.id, me.space);
    expect(found.map((p) => p.faceCount).sort()).toEqual([6, 7]);

    // Name the person in the first photo's first face: that's Jordan.
    const jordanId = (await people.facesOf(me.id, shots[0]!.assetId))[0]!.personId!;
    await people.update(me.id, jordanId, { name: 'Jordan' });
    const timeline = await lib.timeline(me.id, { spaceId: me.space, personId: jordanId });
    expect(timeline.items).toHaveLength(6);

    // A blurrier Jordan face: in the "ask, don't assume" band (0.36–0.42).
    const maybe = await photoWithFaces(me.space, [jordan(77, 2.0)]);
    await regroupNow(me.space);
    expect((await people.facesOf(me.id, maybe.assetId))[0]!.personId).toBeNull();
    const asked = await people.suggestions(me.id, me.space);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      kind: 'face',
      faceId: maybe.faceIds[0],
      person: { name: 'Jordan' },
    });

    // "Yes": joins Jordan, confirmed, and is no longer asked about.
    await people.answer(me.id, {
      kind: 'face',
      faceId: maybe.faceIds[0]!,
      personId: jordanId,
      same: true,
    });
    expect((await people.facesOf(me.id, maybe.assetId))[0]).toMatchObject({
      personName: 'Jordan',
      locked: true,
    });
    expect(await people.suggestions(me.id, me.space)).toEqual([]);
  });

  it('remembers “not them”, merges by name, and keeps confirmed faces through regrouping', async () => {
    const me = await user('corrections');
    await people.setEnabled(me.id, me.space, true);
    const alex = looks(21);
    const shots = [];
    for (let i = 0; i < 6; i++) shots.push(await photoWithFaces(me.space, [alex(i)]));
    await regroupNow(me.space);
    const [group] = await people.list(me.id, me.space);
    await people.update(me.id, group!.id, { name: 'Alex' });

    // One face isn't Alex: it leaves and never comes back.
    const wrong = shots[5]!.faceIds[0]!;
    await people.rejectFace(me.id, wrong, group!.id);
    expect(await outbox('media.people.regroup@v1', me.space)).toBeGreaterThan(0);
    await regroupNow(me.space);
    expect((await people.facesOf(me.id, shots[5]!.assetId))[0]!.personId).toBeNull();
    expect(
      (await people.suggestions(me.id, me.space)).some(
        (s) => s.kind === 'face' && s.faceId === wrong,
      ),
    ).toBe(false);

    // Naming it after someone who exists merges into them (one name, one person).
    const other = await people.assignFace(me.id, wrong, { name: 'Robin' });
    const robinFace2 = (await photoWithFaces(me.space, [looks(99)(1)])).faceIds[0]!;
    await people.assignFace(me.id, robinFace2, { name: 'robin' });
    const named = await people.list(me.id, me.space);
    expect(named.map((p) => [p.name, p.faceCount])).toEqual(
      expect.arrayContaining([
        ['Alex', 5],
        ['Robin', 2],
      ]),
    );
    expect(named.find((p) => p.name === 'Robin')!.id).toBe(other.personId);
  });

  it('keeps people private to the library, and only editors change them', async () => {
    const stranger = await user('stranger');
    const viewer = await user('viewer');
    const me = await teamWith(await user('private'), viewer, 'viewer');
    await people.setEnabled(me.id, me.space, true);
    const face = looks(31);
    const shots = [];
    for (let i = 0; i < 5; i++) shots.push(await photoWithFaces(me.space, [face(i)]));
    await regroupNow(me.space);
    const [p] = await people.list(me.id, me.space);

    expect(await kind(people.list(stranger.id, me.space))).toBe('not_found');
    expect(await kind(people.get(stranger.id, p!.id))).toBe('not_found');
    expect(await kind(people.faceCrop(stranger.id, shots[0]!.faceIds[0]!))).toBe('not_found');
    expect((await people.list(viewer.id, me.space)).length).toBe(1);
    expect(await kind(people.update(viewer.id, p!.id, { name: 'Nope' }))).toBe('forbidden');
    expect(await kind(people.suggestions(viewer.id, me.space))).toBe('forbidden');

    const crop = await people.faceCrop(me.id, shots[0]!.faceIds[0]!, 96);
    expect((await sharp(crop.body).metadata()).width).toBe(96);
  });

  it('forgets every face when a library turns it off, and records both switches in the audit log', async () => {
    const me = await user('forget');
    await people.setEnabled(me.id, me.space, true);
    const face = looks(41);
    for (let i = 0; i < 5; i++) await photoWithFaces(me.space, [face(i)]);
    await regroupNow(me.space);
    expect(await people.list(me.id, me.space)).toHaveLength(1);

    await people.setEnabled(me.id, me.space, false);
    const left = await withSystem(h.db, async (tx) => ({
      faces: (await tx.select().from(schema.faces).where(eq(schema.faces.spaceId, me.space)))
        .length,
      people: (await tx.select().from(schema.people).where(eq(schema.people.spaceId, me.space)))
        .length,
      audit: (
        await tx
          .select({ action: schema.auditEvents.action })
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.resourceId, me.space))
      ).map((r) => r.action),
    }));
    expect(left).toEqual({
      faces: 0,
      people: 0,
      audit: ['faces.library.enabled', 'faces.library.disabled'],
    });
  });
});
