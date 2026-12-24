import { createHash, randomUUID } from 'node:crypto';
import { schema, withSystem } from '@keepbox/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  type Harness,
} from '../../../test/harness.ts';

let h: Harness;
let alice: { token: string; space: string };
let bob: { token: string; space: string };

async function person(admin: string, name: string) {
  const { email } = await createUser(h, admin, name);
  const token = (await login(h, email)).token;
  const spaces = (await call(h, 'GET', '/spaces', { token })).json<
    { id: string; kind: string }[]
  >();
  return { token, space: spaces.find((s) => s.kind === 'personal')!.id };
}

/** A library item with a given fingerprint and size (no bytes needed here). */
async function item(spaceId: string, name: string, fingerprint: bigint, width: number) {
  const [a] = await withSystem(h.db.db, async (tx) => {
    const sha256 = createHash('sha256').update(randomUUID()).digest('hex');
    const key = `blobs/zz/${randomUUID()}`;
    await tx.insert(schema.blobs).values({ key, sizeBytes: width * 10, sha256 });
    return tx
      .insert(schema.assets)
      .values({
        spaceId,
        kind: 'photo',
        blobKey: key,
        sizeBytes: width * 10,
        sha256,
        mimeType: 'image/jpeg',
        originalName: name,
        width,
        height: Math.round(width * 0.75),
        fingerprint,
      })
      .returning();
  });
  return a!.id;
}

beforeAll(async () => {
  h = await createHarness();
  const admin = (await createAdmin(h)).token;
  alice = await person(admin, 'alice');
  bob = await person(admin, 'bob');
});
afterAll(() => h.close());

describe('near-duplicates', () => {
  it('groups near-identical pictures, best first, and remembers “not duplicates”', async () => {
    const small = await item(alice.space, 'small.jpg', 0x0f0f0f0f0f0f0f0fn, 800);
    const big = await item(alice.space, 'big.jpg', 0x0f0f0f0f0f0f0f0en, 4000); // 1 bit apart
    const other = await item(alice.space, 'other.jpg', -0x0f0f0f0f0f0f0f10n, 4000);
    const res = (
      await call(h, 'GET', `/media/duplicates?spaceId=${alice.space}`, { token: alice.token })
    ).json<{ canEdit: boolean; groups: { id: string; originalName: string }[][] }>();
    expect(res.canEdit).toBe(true);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0]!.map((a) => a.id)).toEqual([big, small]); // most pixels first
    expect(res.groups.flat().map((a) => a.id)).not.toContain(other);

    expect(
      (await call(h, 'GET', `/media/duplicates?spaceId=${alice.space}`, { token: bob.token }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await call(h, 'POST', '/media/duplicates/not', {
          token: bob.token,
          body: { ids: [small, big] },
        })
      ).statusCode,
    ).toBe(404);

    expect(
      (
        await call(h, 'POST', '/media/duplicates/not', {
          token: alice.token,
          body: { ids: [small, big] },
        })
      ).statusCode,
    ).toBe(204);
    const after = (
      await call(h, 'GET', `/media/duplicates?spaceId=${alice.space}`, { token: alice.token })
    ).json<{ groups: unknown[] }>();
    expect(after.groups).toEqual([]);
  });

  it('queues fingerprints for older items', async () => {
    const res = await call(h, 'POST', '/media/duplicates/scan', {
      token: alice.token,
      body: { spaceId: alice.space },
    });
    expect(res.statusCode).toBe(202);
    const queued = await withSystem(h.db.db, (tx) => tx.select().from(schema.outbox));
    expect(queued.some((e) => e.type === 'media.fingerprints.scan@v1')).toBe(true);
  });
});
