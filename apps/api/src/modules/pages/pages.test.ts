import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  type Harness,
} from '../../../test/harness.ts';
import { topicResource } from '../realtime/hub.ts';
import { cleanDoc } from './service.ts';

let h: Harness;
let adminToken: string;

interface Person {
  id: string;
  token: string;
  space: string;
}
async function person(name: string): Promise<Person> {
  const { email, id } = await createUser(h, adminToken, name);
  const { token } = await login(h, email);
  const spaces = (await call(h, 'GET', '/spaces', { token })).json<
    { id: string; kind: string }[]
  >();
  return { id, token, space: spaces.find((s) => s.kind === 'personal')!.id };
}

interface Page {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  isHome: boolean;
  revision: number;
  content: { type: 'doc'; content?: unknown[] };
  canEdit: boolean;
  canComment: boolean;
  updatedBy: { id: string; name: string } | null;
}
interface Tree {
  pages: { id: string; parentId: string | null; position: number; title: string }[];
  canEdit: boolean;
}

const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const doc = (...blocks: unknown[]) => ({ type: 'doc', content: blocks });

const create = async (p: Person, body: Record<string, unknown>) => {
  const res = await call(h, 'POST', '/pages', { token: p.token, body });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json<Page>();
};
const get = (p: Person, id: string) => call(h, 'GET', `/pages/${id}`, { token: p.token });
const save = (p: Person, id: string, body: Record<string, unknown>) =>
  call(h, 'PATCH', `/pages/${id}`, { token: p.token, body });
const tree = async (p: Person, spaceId: string) =>
  (await call(h, 'GET', `/pages?spaceId=${spaceId}`, { token: p.token })).json<Tree>();

let alice: Person;
let bob: Person;
let carol: Person;
let team: string;

beforeAll(async () => {
  h = await createHarness({ realtime: { coalesceMs: 20 } });
  adminToken = (await createAdmin(h)).token;
  alice = await person('Alice');
  bob = await person('Bob');
  carol = await person('Carol');
  team = (await call(h, 'POST', '/spaces', { token: alice.token, body: { name: 'Choir' } })).json<{
    id: string;
  }>().id;
  // Bob edits; Carol only reads.
  for (const [who, role] of [
    [bob, 'editor'],
    [carol, 'viewer'],
  ] as const) {
    const res = await call(h, 'PUT', `/spaces/${team}/members`, {
      token: alice.token,
      body: { principalType: 'user', principalId: who.id, role },
    });
    if (res.statusCode !== 204) throw new Error(res.body);
  }
});
afterAll(() => h.close());

describe('content', () => {
  it('keeps the words for search and drops unsafe links and images', () => {
    const { doc: cleaned, text } = cleanDoc(
      doc(
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Tour' }] },
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'click',
              marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }, { type: 'bold' }],
            },
            {
              type: 'text',
              text: ' ok',
              marks: [{ type: 'link', attrs: { href: '/files?open=1' } }],
            },
          ],
        },
        { type: 'image', attrs: { src: 'data:text/html,<script>' } },
      ),
    );
    expect(text).toBe('Tour\nclick ok');
    const p = (cleaned.content![1] as { content: { marks: { type: string }[] }[] }).content;
    expect(p[0]!.marks.map((m) => m.type)).toEqual(['bold']);
    expect(p[1]!.marks.map((m) => m.type)).toEqual(['link']);
    expect((cleaned.content![2] as { attrs: { src: unknown } }).attrs.src).toBeNull();
    expect(() => cleanDoc({ type: 'paragraph' })).toThrow();
  });
});

describe('who may read and write', () => {
  it('follows the space: editors write, viewers read, others see nothing', async () => {
    const page = await create(bob, {
      spaceId: team,
      title: 'Rehearsals',
      content: doc(para('Tuesdays at 7')),
    });
    expect(page.canEdit).toBe(true);

    const asCarol = (await get(carol, page.id)).json<Page>();
    expect(asCarol.title).toBe('Rehearsals');
    expect(asCarol.canEdit).toBe(false);
    expect(asCarol.canComment).toBe(false);
    expect((await save(carol, page.id, { title: 'Mine now' })).statusCode).toBe(403);
    expect(
      (await call(h, 'POST', '/pages', { token: carol.token, body: { spaceId: team } })).statusCode,
    ).toBe(403);
    expect((await tree(carol, team)).canEdit).toBe(false);

    // Someone outside the space doesn't learn it exists.
    const outsider = await person('Dave');
    expect((await get(outsider, page.id)).statusCode).toBe(404);
    expect(
      (await call(h, 'GET', `/pages?spaceId=${team}`, { token: outsider.token })).statusCode,
    ).toBe(404);
    expect(
      (await call(h, 'GET', `/pages/search?q=Tuesdays`, { token: outsider.token })).json<
        unknown[]
      >(),
    ).toEqual([]);
  });

  it('works in a personal space too, for its owner only', async () => {
    const mine = await create(alice, { spaceId: alice.space, title: 'Ideas' });
    expect((await get(alice, mine.id)).statusCode).toBe(200);
    expect((await get(bob, mine.id)).statusCode).toBe(404);
  });
});

describe('saving', () => {
  it('refuses a save made from an older revision, so nothing is overwritten unseen', async () => {
    const page = await create(alice, { spaceId: team, title: 'Setlist' });
    const first = await save(alice, page.id, {
      baseRevision: page.revision,
      content: doc(para('One')),
    });
    expect(first.statusCode).toBe(200);
    const saved = first.json<Page>();
    expect(saved.revision).toBe(page.revision + 1);
    expect(saved.updatedBy?.id).toBe(alice.id);

    // Bob was still on the first revision.
    const stale = await save(bob, page.id, {
      baseRevision: page.revision,
      content: doc(para('Two')),
    });
    expect(stale.statusCode).toBe(409);
    expect((await get(bob, page.id)).json<Page>().content).toEqual(doc(para('One')));
    // Content saves must say what they're based on; a title alone needn't.
    expect((await save(bob, page.id, { content: doc() })).statusCode).toBe(400);
    const renamed = (await save(bob, page.id, { title: '  Setlist  (spring) ' })).json<Page>();
    expect(renamed.title).toBe('Setlist (spring)');
    // Renaming doesn't move the revision, so someone typing isn't refused.
    expect(renamed.revision).toBe(saved.revision);
    expect(
      (await save(alice, page.id, { baseRevision: saved.revision, content: doc(para('Three')) }))
        .statusCode,
    ).toBe(200);
  });

  it('keeps one version per editing session, and restores one as a new save', async () => {
    const page = await create(alice, { spaceId: team, title: 'Notes' });
    let rev = page.revision;
    for (const words of ['a', 'ab', 'abc']) {
      rev = (
        await save(alice, page.id, { baseRevision: rev, content: doc(para(words)) })
      ).json<Page>().revision;
    }
    rev = (await save(bob, page.id, { baseRevision: rev, content: doc(para('bob')) })).json<Page>()
      .revision;
    const versions = (
      await call(h, 'GET', `/pages/${page.id}/versions`, { token: carol.token })
    ).json<{ id: string; author: { id: string } | null }[]>();
    expect(versions.map((v) => v.author?.id)).toEqual([bob.id, alice.id]);
    const alices = versions[1]!.id;
    expect(
      (await call(h, 'GET', `/pages/${page.id}/versions/${alices}`, { token: carol.token })).json<{
        content: unknown;
      }>().content,
    ).toEqual(doc(para('abc')));

    expect(
      (
        await call(h, 'POST', `/pages/${page.id}/versions/${alices}/restore`, {
          token: carol.token,
        })
      ).statusCode,
    ).toBe(403);
    const restored = (
      await call(h, 'POST', `/pages/${page.id}/versions/${alices}/restore`, { token: bob.token })
    ).json<Page>();
    expect(restored.content).toEqual(doc(para('abc')));
    expect(restored.revision).toBe(rev + 1);
  });
});

describe('the tree', () => {
  it('nests, orders and moves pages, but never inside themselves', async () => {
    const space = (
      await call(h, 'POST', '/spaces', { token: alice.token, body: { name: 'Tree' } })
    ).json<{ id: string }>().id;
    const a = await create(alice, { spaceId: space, title: 'A' });
    const b = await create(alice, { spaceId: space, title: 'B' });
    const a1 = await create(alice, { spaceId: space, title: 'A1', parentId: a.id });
    const titles = async () =>
      (await tree(alice, space)).pages
        .map((p) => `${p.title}<${p.parentId === a.id ? 'A' : p.parentId === b.id ? 'B' : '-'}`)
        .sort();
    expect(await titles()).toEqual(['A1<A', 'A<-', 'B<-']);

    // B to the front, then A under B.
    await call(h, 'POST', `/pages/${b.id}/move`, {
      token: alice.token,
      body: { parentId: null, index: 0 },
    });
    expect((await tree(alice, space)).pages.filter((p) => !p.parentId).map((p) => p.title)).toEqual(
      ['B', 'A'],
    );
    const moved = await call(h, 'POST', `/pages/${a.id}/move`, {
      token: alice.token,
      body: { parentId: b.id, index: 5 },
    });
    expect(moved.statusCode).toBe(200);
    expect(await titles()).toEqual(['A1<A', 'A<B', 'B<-']);

    // B under A1 would be a loop (A1 is inside A, which is inside B).
    const loop = await call(h, 'POST', `/pages/${b.id}/move`, {
      token: alice.token,
      body: { parentId: a1.id, index: 0 },
    });
    expect(loop.statusCode).toBe(400);
    // Not into another space.
    const elsewhere = await create(alice, { spaceId: team, title: 'Elsewhere' });
    expect(
      (
        await call(h, 'POST', `/pages/${a.id}/move`, {
          token: alice.token,
          body: { parentId: elsewhere.id, index: 0 },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('trashes a page with its subpages, and restores them together', async () => {
    const space = (
      await call(h, 'POST', '/spaces', { token: alice.token, body: { name: 'Trash' } })
    ).json<{ id: string }>().id;
    const top = await create(alice, { spaceId: space, title: 'Top', home: true });
    const child = await create(alice, { spaceId: space, title: 'Child', parentId: top.id });
    expect(
      (await call(h, 'GET', `/pages/home?spaceId=${space}`, { token: alice.token })).json(),
    ).toEqual({
      id: top.id,
    });

    expect(
      (await call(h, 'POST', `/pages/${top.id}/trash`, { token: alice.token })).statusCode,
    ).toBe(204);
    expect((await tree(alice, space)).pages).toEqual([]);
    expect(
      (await call(h, 'GET', `/pages/home?spaceId=${space}`, { token: alice.token })).json(),
    ).toEqual({
      id: null,
    });
    const trash = (
      await call(h, 'GET', `/pages/trash?spaceId=${space}`, { token: alice.token })
    ).json<{ id: string; subpages: number }[]>();
    expect(trash).toEqual([expect.objectContaining({ id: top.id, subpages: 1 })]);
    // Only the trashed page itself is restored or deleted, and nothing changes while it's there.
    expect(
      (await call(h, 'POST', `/pages/${child.id}/restore`, { token: alice.token })).statusCode,
    ).toBe(400);
    expect((await save(alice, top.id, { title: 'Edited' })).statusCode).toBe(400);

    const back = (
      await call(h, 'POST', `/pages/${top.id}/restore`, { token: alice.token })
    ).json<Page>();
    expect(back.isHome).toBe(false);
    expect((await tree(alice, space)).pages.map((p) => p.title)).toEqual(['Top', 'Child']);

    await call(h, 'POST', `/pages/${top.id}/trash`, { token: alice.token });
    expect((await call(h, 'DELETE', `/pages/${top.id}`, { token: alice.token })).statusCode).toBe(
      204,
    );
    expect((await get(alice, child.id)).statusCode).toBe(404);
  });

  it('has at most one home page per space', async () => {
    const space = (
      await call(h, 'POST', '/spaces', { token: alice.token, body: { name: 'Homes' } })
    ).json<{ id: string }>().id;
    const one = await create(alice, { spaceId: space, title: 'One', home: true });
    const two = await create(alice, { spaceId: space, title: 'Two' });
    await call(h, 'PUT', `/pages/${two.id}/home`, { token: alice.token, body: { home: true } });
    expect((await get(alice, one.id)).json<Page>().isHome).toBe(false);
    expect((await get(alice, two.id)).json<Page>().isHome).toBe(true);
  });
});

describe('search', () => {
  it('finds pages by title and words, in the spaces you can see', async () => {
    await create(bob, {
      spaceId: team,
      title: 'Concert logistics',
      content: doc(para('The truck leaves from the loading dock at noon.')),
    });
    const hits = (
      await call(h, 'GET', `/pages/search?q=loading%20dock&spaceId=${team}`, { token: carol.token })
    ).json<{ title: string; excerpt: string }[]>();
    expect(hits.map((x) => x.title)).toContain('Concert logistics');
    expect(hits[0]!.excerpt).toContain('loading dock');
    const byTitle = (await call(h, 'GET', '/pages/search?q=logist', { token: carol.token })).json<
      { title: string }[]
    >();
    expect(byTitle.map((x) => x.title)).toContain('Concert logistics');
  });
});

describe('comments, activity and live updates', () => {
  it('lets commenters discuss a page and shows page changes in the space’s activity', async () => {
    const page = await create(alice, { spaceId: team, title: 'Robes' });
    await save(alice, page.id, { baseRevision: page.revision, content: doc(para('Blue')) });
    await save(alice, page.id, { title: 'Robes and stoles' });

    const posted = await call(h, 'POST', `/comments/pages.page/${page.id}`, {
      token: bob.token,
      body: { body: `Ordered! @{${alice.id}}` },
    });
    expect(posted.statusCode).toBe(201);
    expect(
      (
        await call(h, 'POST', `/comments/pages.page/${page.id}`, {
          token: carol.token,
          body: { body: 'me too' },
        })
      ).statusCode,
    ).toBe(403);

    const feed = (
      await call(h, 'GET', '/activity?limit=50&pages=true', { token: carol.token })
    ).json<{
      items: { action: string; item: { id: string; kind: string; available: boolean } }[];
    }>();
    // Clients that only know files and folders don't get page events.
    const older = (await call(h, 'GET', '/activity?limit=50', { token: carol.token })).json<{
      items: { item: { kind: string } }[];
    }>();
    expect(older.items.some((i) => i.item.kind === 'page')).toBe(false);
    const mine = feed.items.filter((i) => i.item.id === page.id);
    expect(mine.map((i) => i.action).sort()).toEqual([
      'commented',
      'created',
      'renamed',
      'updated',
    ]);
    expect(mine.every((i) => i.item.kind === 'page' && i.item.available)).toBe(true);
  });

  it('names live topics for a space’s pages and for one page', () => {
    const id = '0193a8f2-6d4c-7c1e-9a3b-5f2e8d1c4b7a';
    expect(topicResource(`pages:${id}`)).toEqual({ type: 'authz.space', id });
    expect(topicResource(`page:${id}`)).toEqual({ type: 'pages.page', id });
    expect(topicResource(`comments:pages.page:${id}`)).toEqual({ type: 'pages.page', id });
  });
});
