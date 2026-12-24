import { collectGarbage, defaultRetention, purgeExpiredTrash } from '@keepbox/files';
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

const folder = async (who: typeof alice, name: string, parentId?: string) =>
  (
    await call(h, 'POST', '/files/folders', {
      token: who.token,
      body: { spaceId: who.space, name, ...(parentId && { parentId }) },
    })
  ).json<{ id: string }>().id;

const file = async (
  who: typeof alice,
  name: string,
  type: string,
  content: string,
  parentId: string,
) =>
  (
    await h.app.inject({
      method: 'PUT',
      url: `/api/v1/files/content?spaceId=${who.space}&name=${encodeURIComponent(name)}&parentId=${parentId}`,
      headers: { authorization: `Bearer ${who.token}`, 'content-type': type },
      payload: content,
    })
  ).json<{ node: { id: string } }>().node.id;

beforeAll(async () => {
  h = await createHarness();
  const admin = (await createAdmin(h)).token;
  alice = await person(admin, 'alice');
  bob = await person(admin, 'bob');
});
afterAll(() => h.close());

describe('import from Files ("Add to Photos")', () => {
  it('two at once with the same pictures both succeed, and each is added once', async () => {
    const a = await folder(alice, `Twin A ${Date.now()}`);
    const b = await folder(alice, `Twin B ${Date.now()}`);
    // Many shared pictures, so the two requests overlap while adding them.
    const stamp = Date.now();
    for (let i = 0; i < 40; i++) {
      await file(alice, `same-${i}.jpg`, 'image/jpeg', `jpeg ${stamp} twin ${i}`, a);
      await file(alice, `same-${i}.jpg`, 'image/jpeg', `jpeg ${stamp} twin ${i}`, b);
    }
    const results = await Promise.all(
      [a, b].map((id) =>
        call(h, 'POST', '/media/import/files', {
          token: alice.token,
          body: { spaceId: alice.space, nodeIds: [id] },
        }),
      ),
    );
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    const added = results.map((r) => r.json<{ added: number }>().added);
    expect(added.reduce((x, y) => x + y, 0)).toBe(40);
  });

  it('adds pictures (not other files), attaches sidecars, makes albums per folder, and is idempotent', async () => {
    const holiday = await folder(alice, `Holiday ${Date.now()}`);
    const day2 = await folder(alice, 'Day 2', holiday);
    const beach = await file(alice, 'beach.jpg', 'image/jpeg', `jpeg ${Date.now()} a`, holiday);
    await file(alice, 'beach.xmp', 'application/rdf+xml', '<x:xmpmeta/>', holiday);
    await file(alice, 'notes.txt', 'text/plain', 'packing list', holiday);
    await file(alice, 'hike.mp4', 'video/mp4', `mp4 ${Date.now()}`, day2);

    const first = await call(h, 'POST', '/media/import/files', {
      token: alice.token,
      body: { spaceId: alice.space, nodeIds: [holiday], albumPerFolder: true },
    });
    expect(first.statusCode).toBe(200);
    const r1 = first.json<{
      added: number;
      alreadyThere: number;
      sidecars: number;
      skipped: number;
      albums: { title: string; created: boolean; added: number }[];
    }>();
    expect(r1).toMatchObject({ added: 2, alreadyThere: 0, sidecars: 1, skipped: 1 });
    expect(
      r1.albums
        .map((a) => [a.title.startsWith('Holiday') ? 'Holiday' : a.title, a.created, a.added])
        .sort(),
    ).toEqual([
      ['Day 2', true, 1],
      ['Holiday', true, 1],
    ]);

    // Again: nothing new, same albums, nothing added twice.
    const r2 = (
      await call(h, 'POST', '/media/import/files', {
        token: alice.token,
        body: { spaceId: alice.space, nodeIds: [holiday], albumPerFolder: true },
      })
    ).json<typeof r1>();
    expect(r2).toMatchObject({ added: 0, alreadyThere: 2 });
    expect(r2.albums.every((a) => !a.created && a.added === 0)).toBe(true);

    // The photo keeps working after the file is deleted from Files for good.
    const timeline = (
      await call(h, 'GET', `/media/timeline?spaceId=${alice.space}`, { token: alice.token })
    ).json<{ items: { id: string; originalName: string }[] }>();
    const photo = timeline.items.find((i) => i.originalName === 'beach.jpg')!;
    await call(h, 'POST', `/files/${beach}/trash`, { token: alice.token });
    await purgeExpiredTrash(
      h.db.db,
      { ...defaultRetention, trashDays: 0 },
      new Date(Date.now() + 60_000),
    );
    await collectGarbage(
      h.db.db,
      h.files.pools,
      { ...defaultRetention, blobGraceHours: 0 },
      new Date(Date.now() + 60_000),
    );
    const original = await call(h, 'GET', `/media/assets/${photo.id}/original`, {
      token: alice.token,
    });
    expect(original.statusCode).toBe(200);
    expect(original.body).toMatch(/^jpeg /);
  });

  it('only imports what you can read, into libraries you can add to', async () => {
    const mine = await folder(alice, `Private ${Date.now()}`);
    await file(alice, 'me.jpg', 'image/jpeg', `jpeg ${Date.now()} b`, mine);
    expect(
      (
        await call(h, 'POST', '/media/import/files', {
          token: bob.token,
          body: { spaceId: bob.space, nodeIds: [mine] },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await call(h, 'POST', '/media/import/files', {
          token: alice.token,
          body: { spaceId: bob.space, nodeIds: [mine] },
        })
      ).statusCode,
    ).toBe(404);
  });
});

describe('albums by title (folder uploads)', () => {
  it('reuses an album with the same title and never adds an item twice', async () => {
    const holiday = await folder(alice, `Pics ${Date.now()}`);
    await file(alice, 'x.jpg', 'image/jpeg', `jpeg ${Date.now()} c`, holiday);
    await call(h, 'POST', '/media/import/files', {
      token: alice.token,
      body: { spaceId: alice.space, nodeIds: [holiday] },
    });
    const item = (
      await call(h, 'GET', `/media/timeline?spaceId=${alice.space}`, { token: alice.token })
    )
      .json<{ items: { id: string; originalName: string }[] }>()
      .items.find((i) => i.originalName === 'x.jpg')!;
    const once = (
      await call(h, 'POST', '/media/albums/by-title', {
        token: alice.token,
        body: { spaceId: alice.space, groups: [{ title: 'Weekend', assetIds: [item.id] }] },
      })
    ).json<{ id: string; created: boolean; added: number }[]>();
    const twice = (
      await call(h, 'POST', '/media/albums/by-title', {
        token: alice.token,
        body: { spaceId: alice.space, groups: [{ title: 'weekend', assetIds: [item.id] }] },
      })
    ).json<{ id: string; created: boolean; added: number }[]>();
    expect(once[0]).toMatchObject({ created: true, added: 1 });
    expect(twice[0]).toMatchObject({ id: once[0]!.id, created: false, added: 0 });
  });
});
