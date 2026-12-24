import { schema, withPrincipal, withSystem } from '@keepbox/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  type Harness,
} from '../../../test/harness.ts';
import { mentionedIds } from './service.ts';

let h: Harness;
let adminToken: string;

interface Person {
  id: string;
  token: string;
  space: string;
  name: string;
  sessionId: string;
}
async function person(name: string): Promise<Person> {
  const { email, id } = await createUser(h, adminToken, name);
  const auth = await login(h, email);
  const spaces = (await call(h, 'GET', '/spaces', { token: auth.token })).json<
    { id: string; kind: string }[]
  >();
  return {
    id,
    name,
    token: auth.token,
    sessionId: auth.session.id,
    space: spaces.find((s) => s.kind === 'personal')!.id,
  };
}

const folder = async (p: Person, name: string, parentId?: string) => {
  const res = await call(h, 'POST', '/files/folders', {
    token: p.token,
    body: { spaceId: p.space, name, ...(parentId && { parentId }) },
  });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json<{ id: string }>().id;
};
const share = async (p: Person, nodeId: string, to: string, role: string, type = 'user') => {
  const res = await call(h, 'POST', `/access/files.node/${nodeId}`, {
    token: p.token,
    body: { principalType: type, principalId: to, role },
  });
  if (res.statusCode !== 200) throw new Error(res.body);
  return res.json<{ grantId: string }>().grantId;
};

interface Thread {
  comments: {
    id: string;
    author: { id: string; name: string } | null;
    body: string;
    editedAt: string | null;
    canEdit: boolean;
    canDelete: boolean;
  }[];
  people: Record<string, string>;
  canComment: boolean;
  readAt: string | null;
}
const thread = (p: Person, id: string, type = 'files.node') =>
  call(h, 'GET', `/comments/${type}/${id}`, { token: p.token });
const post = (p: Person, id: string, body: string, type = 'files.node') =>
  call(h, 'POST', `/comments/${type}/${id}`, { token: p.token, body: { body } });
const counts = async (p: Person, ids: string[]) =>
  (
    await call(h, 'POST', '/comments/counts', {
      token: p.token,
      body: { type: 'files.node', ids },
    })
  ).json<Record<string, { total: number; unread: number }>>();

const mention = (p: Person) => `@{${p.id}}`;

let alice: Person;
let bob: Person;
let carol: Person;
let dave: Person;

beforeAll(async () => {
  h = await createHarness({ realtime: { coalesceMs: 20 } });
  adminToken = (await createAdmin(h)).token;
  alice = await person('Alice');
  bob = await person('Bob');
  carol = await person('Carol');
  dave = await person('Dave');
});
afterAll(() => h.close());

describe('mention syntax', () => {
  it('finds each mentioned ID once', () => {
    const a = '0193a8f2-6d4c-7c1e-9a3b-5f2e8d1c4b7a';
    const b = '0193a8f2-6d4c-7c1e-9a3b-5f2e8d1c4b7b';
    expect(mentionedIds(`hi @{${a}} and @{${b}}, @{${a}} again; @{nope} @${a}`)).toEqual([a, b]);
  });
});

describe('who may read and write', () => {
  it('follows the item’s access: none, viewer, commenter', async () => {
    const doc = await folder(alice, 'Plans');
    expect((await post(alice, doc, 'First!')).statusCode).toBe(201);

    // No access: the item doesn't exist as far as Bob can tell.
    expect((await thread(bob, doc)).statusCode).toBe(404);
    expect((await post(bob, doc, 'hello?')).statusCode).toBe(404);

    // Viewers read but can't comment.
    const grant = await share(alice, doc, bob.id, 'viewer');
    const viewing = (await thread(bob, doc)).json<Thread>();
    expect(viewing.canComment).toBe(false);
    expect(viewing.comments.map((c) => c.body)).toEqual(['First!']);
    expect((await post(bob, doc, 'Can I?')).statusCode).toBe(403);

    // Commenters can.
    await call(h, 'DELETE', `/access/grants/${grant}`, { token: alice.token });
    await share(alice, doc, bob.id, 'commenter');
    expect((await thread(bob, doc)).json<Thread>().canComment).toBe(true);
    const posted = await post(bob, doc, 'Looks good');
    expect(posted.statusCode).toBe(201);
    expect(posted.json<{ comment: { author: { name: string } } }>().comment.author.name).toBe(
      'Bob',
    );
  });

  it('applies to comments on files inside a shared folder', async () => {
    const top = await folder(alice, 'Shared tree');
    const inner = await folder(alice, 'Inner', top);
    await share(alice, top, carol.id, 'commenter');
    expect((await post(carol, inner, 'Inherited access works')).statusCode).toBe(201);
  });

  it('is enforced by the database itself, not only by the API', async () => {
    const secret = await folder(alice, 'Secret');
    await post(alice, secret, 'Private note');
    // Bob, straight against the database: sees nothing and can't write.
    const seen = await withPrincipal(h.db.db, bob.id, (tx) =>
      tx.select().from(schema.comments).where(eq(schema.comments.resourceId, secret)),
    );
    expect(seen).toHaveLength(0);
    await expect(
      withPrincipal(h.db.db, bob.id, (tx) =>
        tx.insert(schema.comments).values({
          resourceType: 'files.node',
          resourceId: secret,
          authorId: bob.id,
          body: 'sneaky',
        }),
      ),
    ).rejects.toThrow();
    // Nor can anyone post under someone else's name.
    await expect(
      withPrincipal(h.db.db, alice.id, (tx) =>
        tx.insert(schema.comments).values({
          resourceType: 'files.node',
          resourceId: secret,
          authorId: bob.id,
          body: 'impersonation',
        }),
      ),
    ).rejects.toThrow();
  });

  it('rejects empty and overlong comments', async () => {
    const doc = await folder(alice, 'Limits');
    expect((await post(alice, doc, '   ')).statusCode).toBe(400);
    expect((await post(alice, doc, 'x'.repeat(10_001))).statusCode).toBe(400);
  });
});

describe('mentions', () => {
  it('keeps mentions of people with access and writes everyone else as plain text', async () => {
    const doc = await folder(alice, 'Mentions');
    await share(alice, doc, bob.id, 'viewer');
    const res = await post(
      alice,
      doc,
      `${mention(bob)} and ${mention(carol)}, please look @{00000000-0000-4000-8000-000000000000}`,
    );
    expect(res.statusCode).toBe(201);
    const { comment, people } = res.json<{ comment: { id: string; body: string } }>() as {
      comment: { id: string; body: string };
      people: Record<string, string>;
    };
    expect(comment.body).toBe(`${mention(bob)} and @Carol, please look`);
    expect(people).toEqual({ [bob.id]: 'Bob' });

    // The event for notifications names only Bob.
    const [event] = await withSystem(h.db.db, (tx) =>
      tx
        .select({ payload: schema.outbox.payload })
        .from(schema.outbox)
        .where(
          and(
            eq(schema.outbox.type, 'comments.comment.posted@v1'),
            sql`${schema.outbox.payload}->>'commentId' = ${comment.id}`,
          ),
        ),
    );
    expect(event?.payload).toMatchObject({ mentions: [bob.id], edited: false, authorId: alice.id });
  });

  it('suggests only people who can see the item, including through groups', async () => {
    const doc = await folder(alice, 'Suggestions');
    await share(alice, doc, bob.id, 'viewer');
    const group = await call(h, 'POST', '/groups', {
      token: adminToken,
      body: { name: `Readers ${Date.now()}` },
    });
    const groupId = group.json<{ id: string }>().id;
    await call(h, 'PUT', `/groups/${groupId}/members/${dave.id}`, {
      token: adminToken,
      body: { role: 'member' },
    });
    await share(alice, doc, groupId, 'viewer', 'group');

    const names = async (q: string) =>
      (
        await call(h, 'GET', `/comments/files.node/${doc}/mentionable?q=${q}`, {
          token: alice.token,
        })
      )
        .json<{ displayName: string }[]>()
        .map((p) => p.displayName);
    expect(await names('')).toEqual(['Bob', 'Dave']); // never Carol, never Alice herself
    // (Searches match emails too: test emails end in random hex, which never has a 'v'.)
    expect(await names('dav')).toEqual(['Dave']);
    // Someone without access can't list who has it.
    expect(
      (await call(h, 'GET', `/comments/files.node/${doc}/mentionable`, { token: carol.token }))
        .statusCode,
    ).toBe(404);
  });
});

describe('editing and deleting', () => {
  it('lets authors edit, and authors or the owner delete', async () => {
    const doc = await folder(alice, 'Moderation');
    await share(alice, doc, bob.id, 'commenter');
    const mine = (await post(alice, doc, 'Draft agenda')).json<{ comment: { id: string } }>()
      .comment.id;
    const his = (await post(bob, doc, 'Off-topic')).json<{ comment: { id: string } }>().comment.id;

    expect(
      (await call(h, 'PATCH', `/comments/${mine}`, { token: bob.token, body: { body: 'hacked' } }))
        .statusCode,
    ).toBe(403);
    const edited = await call(h, 'PATCH', `/comments/${mine}`, {
      token: alice.token,
      body: { body: `Final agenda, ${mention(bob)}` },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json<{ comment: { editedAt: string | null } }>().comment.editedAt).not.toBeNull();

    // Bob sees he may delete only his own; Alice owns the folder and may delete his.
    const seen = (await thread(bob, doc)).json<Thread>().comments;
    expect(seen.find((c) => c.id === mine)).toMatchObject({ canEdit: false, canDelete: false });
    expect(seen.find((c) => c.id === his)).toMatchObject({ canEdit: true, canDelete: true });
    expect((await call(h, 'DELETE', `/comments/${mine}`, { token: bob.token })).statusCode).toBe(
      403,
    );
    expect((await call(h, 'DELETE', `/comments/${his}`, { token: alice.token })).statusCode).toBe(
      204,
    );
    expect((await thread(alice, doc)).json<Thread>().comments.map((c) => c.id)).toEqual([mine]);
  });
});

describe('unread counts', () => {
  it('counts others’ comments since you last read', async () => {
    const doc = await folder(alice, 'Counts');
    const quiet = await folder(alice, 'No comments');
    await share(alice, doc, bob.id, 'commenter');
    await post(alice, doc, 'Mine never count as unread for me');
    expect(await counts(alice, [doc, quiet])).toEqual({ [doc]: { total: 1, unread: 0 } });

    await post(bob, doc, 'One');
    await post(bob, doc, 'Two');
    expect((await counts(alice, [doc]))[doc]).toEqual({ total: 3, unread: 2 });
    // Posting marks the thread read for its author: Bob replied, so he has seen it.
    expect((await counts(bob, [doc]))[doc]).toEqual({ total: 3, unread: 0 });

    expect(
      (await call(h, 'POST', `/comments/files.node/${doc}/read`, { token: alice.token }))
        .statusCode,
    ).toBe(204);
    expect((await counts(alice, [doc]))[doc]).toEqual({ total: 3, unread: 0 });
    // Items you can't see are simply left out.
    expect(await counts(carol, [doc])).toEqual({});
  });
});

describe('lifecycle', () => {
  it('removes comments when their item is deleted for good', async () => {
    const doc = await folder(alice, 'Short-lived');
    await post(alice, doc, 'Bye soon');
    await call(h, 'POST', `/files/${doc}/trash`, { token: alice.token });
    expect((await thread(alice, doc)).json<Thread>().comments).toHaveLength(1); // trash keeps them
    expect((await call(h, 'DELETE', `/files/${doc}`, { token: alice.token })).statusCode).toBe(204);
    const left = await withSystem(h.db.db, (tx) =>
      tx.select().from(schema.comments).where(eq(schema.comments.resourceId, doc)),
    );
    expect(left).toHaveLength(0);
  });

  it('comments on albums too', async () => {
    const album = await call(h, 'POST', '/media/albums', {
      token: alice.token,
      body: { spaceId: alice.space, title: 'Trip' },
    });
    expect(album.statusCode).toBe(201);
    const id = album.json<{ id: string }>().id;
    expect((await post(alice, id, 'Great trip', 'media.album')).statusCode).toBe(201);
    expect((await thread(bob, id, 'media.album')).statusCode).toBe(404);
  });
});

describe('live updates', () => {
  it('tells open threads and the folder listing about new comments', async () => {
    const parent = await folder(alice, 'Live comments');
    const doc = await folder(alice, 'Doc', parent);
    await share(alice, doc, bob.id, 'commenter');
    let text = '';
    const id = h.realtime.connect(bob.id, bob.sessionId, {
      write: (c) => void (text += c),
      end: () => {},
    })!;
    const res = await call(h, 'PUT', `/realtime/${id}/topics`, {
      token: bob.token,
      body: { topics: [`comments:files.node:${doc}`, `comments:files.node:${parent}`] },
    });
    // Bob sees the doc, not its parent folder.
    expect(res.json()).toEqual({
      accepted: [`comments:files.node:${doc}`],
      denied: [`comments:files.node:${parent}`],
    });

    await post(alice, doc, 'Ping');
    const deadline = Date.now() + 3000;
    while (!text.includes(`comments:files.node:${doc}`) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 20));
    expect(text).toContain(`comments:files.node:${doc}`);
    h.realtime.disconnect(id);
  });
});
