import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { AuthzError } from '@keepbox/authz';
import { createDb, schema, withSystem, type DbHandle } from '@keepbox/db';
import { LocalBlobStore } from '@keepbox/storage';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  FilesService,
  LinkLockedError,
  LinkPasswordError,
  LinkUnavailableError,
  ShareLinks,
  zipStream,
  type ShareLink,
} from './index.ts';

let h: DbHandle;
let root: string;
let files: FilesService;
let links: ShareLinks;
let alice: { id: string; space: string };
let bob: { id: string; space: string };

const ip = { ip: '203.0.113.7' };
const body = (s: string) => Readable.from([Buffer.from(s)]);
const read = async (r: Readable) => Buffer.concat(await r.toArray()).toString();

async function person(name: string) {
  return withSystem(h.db, async (tx) => {
    const [u] = await tx
      .insert(schema.users)
      .values({ email: `${name}+${randomUUID().slice(0, 8)}@example.test`, displayName: name })
      .returning({ id: schema.users.id });
    const [s] = await tx
      .insert(schema.spaces)
      .values({ kind: 'personal', name, ownerUserId: u!.id })
      .returning({ id: schema.spaces.id });
    await tx
      .insert(schema.spaceMembers)
      .values({ spaceId: s!.id, principalType: 'user', principalId: u!.id, role: 'owner' });
    return { id: u!.id, space: s!.id };
  });
}

const kind = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) =>
      e instanceof LinkUnavailableError
        ? 'unavailable'
        : e instanceof LinkPasswordError
          ? 'password'
          : e instanceof AuthzError
            ? e.kind
            : `other: ${String(e)}`,
  );

/** A folder "Trip" with two photos and a subfolder, plus a private sibling file. */
async function trip() {
  const folder = await files.createFolder(
    alice.id,
    { spaceId: alice.space, parentId: null },
    `Trip ${randomUUID().slice(0, 4)}`,
  );
  const a = await files.upload(alice.id, {
    spaceId: alice.space,
    parentId: folder.id,
    name: 'a.jpg',
    body: body('AAA'),
    contentType: 'image/jpeg',
  });
  const sub = await files.createFolder(
    alice.id,
    { spaceId: alice.space, parentId: folder.id },
    'Day 2',
  );
  const b = await files.upload(alice.id, {
    spaceId: alice.space,
    parentId: sub.id,
    name: 'b.jpg',
    body: body('BBB'),
    contentType: 'image/jpeg',
  });
  const secret = await files.upload(alice.id, {
    spaceId: alice.space,
    parentId: null,
    name: `secret-${randomUUID().slice(0, 4)}.txt`,
    body: body('nope'),
  });
  return { folder, a: a.node, sub, b: b.node, secret: secret.node };
}

const visit = async (token: string, password?: string) => {
  const { session } = await links.open(token, password, ip);
  return links.access(token, session);
};

beforeAll(async () => {
  h = createDb(inject('databaseUrl'), { max: 6 });
  root = await mkdtemp(join(tmpdir(), 'cloud-links-'));
  files = new FilesService(h.db, new LocalBlobStore(root));
  links = new ShareLinks(h.db, files, {
    appSecret: 'l'.repeat(40),
    policy: { enabled: true, maxDays: 0 },
  });
  alice = await person('alice');
  bob = await person('bob');
});
afterAll(async () => {
  await h.close();
  await rm(root, { recursive: true, force: true });
});

describe('view links', () => {
  it('show the shared folder and everything inside it, and nothing else', async () => {
    const t = await trip();
    const { token } = await links.create(alice.id, { nodeId: t.folder.id, scope: 'view' });
    const info = await links.info(token);
    expect(info).toMatchObject({
      name: t.folder.name,
      kind: 'folder',
      scope: 'view',
      requiresPassword: false,
    });

    const link = await visit(token);
    expect((await links.listItems(link, null)).map((n) => n.name).sort()).toEqual([
      'Day 2',
      'a.jpg',
    ]);
    expect((await links.listItems(link, t.sub.id)).map((n) => n.name)).toEqual(['b.jpg']);
    expect(await read((await links.openContent(link, t.b.id, ip)).stream.body)).toBe('BBB');

    // Outside the shared folder: invisible, as if it didn't exist.
    expect(await kind(links.openContent(link, t.secret.id, ip))).toBe('not_found');
    expect(await kind(links.listItems(link, randomUUID()))).toBe('not_found');
    // Breadcrumbs never reveal folders above the shared one.
    expect((await links.folder(link, t.sub.id)).ancestors).toEqual([]);
  });

  it('can’t change anything', async () => {
    const t = await trip();
    const { token } = await links.create(alice.id, { nodeId: t.folder.id, scope: 'view' });
    const link = await visit(token);
    expect(
      await kind(links.upload(link, { parentId: null, name: 'x.txt', body: body('x') }, ip)),
    ).toBe('forbidden');
  });

  it('work for a single file', async () => {
    const t = await trip();
    const { token } = await links.create(alice.id, { nodeId: t.a.id, scope: 'view' });
    const link = await visit(token);
    expect((await links.listItems(link, null)).map((n) => n.name)).toEqual(['a.jpg']);
    expect(await read((await links.openContent(link, t.a.id, ip)).stream.body)).toBe('AAA');
  });
});

describe('file-drop links', () => {
  it('accept uploads but never reveal the folder’s contents or overwrite anything', async () => {
    const t = await trip();
    const { token } = await links.create(alice.id, { nodeId: t.folder.id, scope: 'upload' });
    const link = await visit(token);
    expect(await links.listItems(link, null)).toEqual([]);
    expect(await kind(links.openContent(link, t.a.id, ip))).toBe('not_found');

    // Same name as an existing file: it lands next to it under a new name.
    const added = await links.upload(
      link,
      { parentId: null, name: 'a.jpg', body: body('dropped') },
      ip,
    );
    expect(added.node.name).toBe('a (1).jpg');
    const inFolder = (
      await files.list(alice.id, { spaceId: alice.space, parentId: t.folder.id })
    ).map((n) => n.name);
    expect(inFolder).toEqual(expect.arrayContaining(['a.jpg', 'a (1).jpg']));
    expect(await read((await files.openContent(alice.id, t.a.id)).stream.body)).toBe('AAA');
    // Only the shared folder itself, not subfolders.
    expect(
      await kind(links.upload(link, { parentId: t.sub.id, name: 'x', body: body('x') }, ip)),
    ).toBe('not_found');
  });

  it('can only be made on folders, by people who can edit', async () => {
    const t = await trip();
    expect(await kind(links.create(alice.id, { nodeId: t.a.id, scope: 'upload' }))).toBe('invalid');
    expect(await kind(links.create(bob.id, { nodeId: t.folder.id, scope: 'view' }))).toBe(
      'not_found',
    );
  });
});

describe('edit links', () => {
  it('can add files anywhere inside the shared folder', async () => {
    const t = await trip();
    const { token } = await links.create(alice.id, { nodeId: t.folder.id, scope: 'edit' });
    const link = await visit(token);
    await links.upload(link, { parentId: t.sub.id, name: 'c.jpg', body: body('CCC') }, ip);
    expect((await links.listItems(link, t.sub.id)).map((n) => n.name).sort()).toEqual([
      'b.jpg',
      'c.jpg',
    ]);
  });
});

describe('passwords and sessions', () => {
  it('require the password once, then a signed session', async () => {
    const t = await trip();
    const { token } = await links.create(alice.id, {
      nodeId: t.folder.id,
      scope: 'view',
      password: 'hunter22',
    });
    expect((await links.info(token)).requiresPassword).toBe(true);
    expect(await kind(links.open(token, undefined, ip))).toBe('password');
    expect(await kind(links.open(token, 'wrong', ip))).toBe('password');
    const { session } = await links.open(token, 'hunter22', ip);
    expect((await links.access(token, session)).id).toBeTruthy();
    expect(await kind(links.access(token, undefined))).toBe('password');
    expect(await kind(links.access(token, `${session.split('.')[0]}.forged`))).toBe('password');
  });

  it('end when the link is revoked or its password changes', async () => {
    const t = await trip();
    const first = await links.create(alice.id, {
      nodeId: t.folder.id,
      scope: 'view',
      password: 'pass-one',
    });
    const { session } = await links.open(first.token, 'pass-one', ip);
    await withSystem(h.db, (tx) =>
      tx
        .update(schema.links)
        .set({ passwordHash: sql`'$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA'` })
        .where(eq(schema.links.id, first.link.id)),
    );
    expect(await kind(links.access(first.token, session))).toBe('password');

    const second = await links.create(alice.id, { nodeId: t.folder.id, scope: 'view' });
    const link = await visit(second.token);
    await links.revoke(alice.id, second.link.id, ip);
    expect(await kind(links.info(second.token))).toBe('unavailable');
    // Even an already-open session stops working at once: the grant is gone.
    expect(await kind(links.listItems(link, null))).toBe('not_found');
  });

  it('need at least 8 characters for new links', async () => {
    const t = await trip();
    expect(
      await kind(links.create(alice.id, { nodeId: t.folder.id, scope: 'view', password: 'short' })),
    ).toBe('invalid');
  });

  it('lock a link after too many wrong passwords from anyone, until it cools down', async () => {
    const t = await trip();
    const { token, link } = await links.create(alice.id, {
      nodeId: t.folder.id,
      scope: 'view',
      password: 'right password',
    });
    // Ten free guesses, then the eleventh locks it (each from a different address).
    for (let i = 0; i < 11; i++)
      expect(await kind(links.open(token, 'guess', { ip: `198.51.100.${i}` }))).toBe('password');
    const locked = await links.open(token, 'right password', ip).then(
      () => 'ok',
      (e: unknown) => (e instanceof LinkLockedError ? 'locked' : String(e)),
    );
    expect(locked).toBe('locked');
    // Once the lock has passed, the right password works and resets the count.
    await withSystem(h.db, (tx) =>
      tx
        .update(schema.links)
        .set({ lockedUntil: sql`now() - interval '1 second'` })
        .where(eq(schema.links.id, link.id)),
    );
    expect(await kind(links.open(token, 'right password', ip))).toBe('ok');
    const [after] = await withSystem(h.db, (tx) =>
      tx.select().from(schema.links).where(eq(schema.links.id, link.id)),
    );
    expect([after!.failedAttempts, after!.lockedUntil]).toEqual([0, null]);
  });

  it('stop working while whoever made them is disabled', async () => {
    const t = await trip();
    const { token } = await links.create(alice.id, { nodeId: t.folder.id, scope: 'upload' });
    const setStatus = (status: 'active' | 'disabled') =>
      withSystem(h.db, (tx) =>
        tx.update(schema.users).set({ status }).where(eq(schema.users.id, alice.id)),
      );
    await setStatus('disabled');
    try {
      expect(await kind(links.info(token))).toBe('unavailable');
    } finally {
      await setStatus('active');
    }
    expect(await kind(links.info(token))).toBe('ok');
  });

  it('a session for one link can’t be used for another', async () => {
    const t = await trip();
    const one = await links.create(alice.id, { nodeId: t.folder.id, scope: 'view' });
    const two = await links.create(alice.id, { nodeId: t.sub.id, scope: 'view' });
    const { session } = await links.open(one.token, undefined, ip);
    expect(await kind(links.access(two.token, session))).toBe('password');
  });
});

describe('expiry, trash and policy', () => {
  it('stops working after expiry and when the item is trashed', async () => {
    const t = await trip();
    const soon = await links.create(alice.id, {
      nodeId: t.folder.id,
      scope: 'view',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const link = await visit(soon.token);
    await withSystem(h.db, async (tx) => {
      await tx
        .update(schema.links)
        .set({ expiresAt: sql`now() - interval '1 second'` })
        .where(eq(schema.links.id, soon.link.id));
      await tx
        .update(schema.grants)
        .set({ expiresAt: sql`now() - interval '1 second'` })
        .where(eq(schema.grants.principalId, soon.link.id));
    });
    expect(await kind(links.info(soon.token))).toBe('unavailable');
    expect(await kind(links.listItems(link, null))).toBe('not_found');

    const other = await links.create(alice.id, { nodeId: t.folder.id, scope: 'view' });
    // A file trashed inside the shared folder can't be opened by its ID any
    // more (security review L2).
    const live = await visit(other.token);
    await files.trash(alice.id, t.b.id);
    expect(await kind(links.openContent(live, t.b.id, ip))).toBe('not_found');
    expect(await kind(links.folder(live, t.sub.id))).toBe('ok');
    await files.trash(alice.id, t.sub.id);
    expect(await kind(links.folder(live, t.sub.id))).toBe('not_found');
    // The owner still can, from the trash.
    expect(await read((await files.openContent(alice.id, t.b.id)).stream.body)).toBe('BBB');

    await files.trash(alice.id, t.folder.id);
    expect(await kind(links.info(other.token))).toBe('unavailable');
  });

  it('respects the installation’s policy', async () => {
    const t = await trip();
    const off = new ShareLinks(h.db, files, {
      appSecret: 'l'.repeat(40),
      policy: { enabled: false, maxDays: 0 },
    });
    expect(await kind(off.create(alice.id, { nodeId: t.folder.id, scope: 'view' }))).toBe(
      'forbidden',
    );
    const capped = new ShareLinks(h.db, files, {
      appSecret: 'l'.repeat(40),
      policy: { enabled: true, maxDays: 7 },
    });
    expect(await kind(capped.create(alice.id, { nodeId: t.folder.id, scope: 'view' }))).toBe(
      'invalid',
    );
    expect(
      await kind(
        capped.create(alice.id, {
          nodeId: t.folder.id,
          scope: 'view',
          expiresAt: new Date(Date.now() + 30 * 86_400_000),
        }),
      ),
    ).toBe('invalid');
    expect(
      await kind(
        capped.create(alice.id, {
          nodeId: t.folder.id,
          scope: 'view',
          expiresAt: new Date(Date.now() + 86_400_000),
        }),
      ),
    ).toBe('ok');
  });
});

describe('sharing rules (CLOUD-66)', () => {
  const rules = (set: Partial<typeof schema.instance.$inferInsert>) =>
    withSystem(h.db, (tx) => tx.update(schema.instance).set(set));

  it('pause every kind of link while personal links are off, and bring them back', async () => {
    const t = await trip();
    const view = await links.create(alice.id, { nodeId: t.folder.id, scope: 'view' });
    const drop = await links.create(alice.id, { nodeId: t.folder.id, scope: 'upload' });
    const viewSession = await visit(view.token);
    const dropSession = await visit(drop.token);
    try {
      await rules({ personalLinks: false });
      expect(await kind(links.info(view.token))).toBe('unavailable');
      expect(await kind(links.info(drop.token))).toBe('unavailable');
      // A session opened earlier can't read through the paused grant either.
      expect(await kind(links.openContent(viewSession, t.a.id, ip))).toBe('not_found');
      expect(await kind(links.create(alice.id, { nodeId: t.folder.id, scope: 'view' }))).toBe(
        'forbidden',
      );
    } finally {
      await rules({ personalLinks: true });
    }
    expect(await kind(links.info(view.token))).toBe('ok');
    expect(await read((await links.openContent(viewSession, t.a.id, ip)).stream.body)).toBe('AAA');
    expect(
      await kind(links.upload(dropSession, { parentId: null, name: 'n.txt', body: body('n') }, ip)),
    ).toBe('ok');
  });

  it('need the team space to turn links on', async () => {
    const space = await withSystem(h.db, async (tx) => {
      const [s] = await tx
        .insert(schema.spaces)
        .values({ kind: 'team', name: 'Links team' })
        .returning({ id: schema.spaces.id });
      await tx
        .insert(schema.spaceMembers)
        .values({ spaceId: s!.id, principalType: 'user', principalId: alice.id, role: 'owner' });
      return s!.id;
    });
    const folder = await files.createFolder(alice.id, { spaceId: space, parentId: null }, 'Out');
    expect(await kind(links.create(alice.id, { nodeId: folder.id, scope: 'view' }))).toBe(
      'forbidden',
    );
    await withSystem(h.db, (tx) =>
      tx
        .update(schema.spaceSharing)
        .set({ links: true })
        .where(eq(schema.spaceSharing.spaceId, space)),
    );
    const { token } = await links.create(alice.id, { nodeId: folder.id, scope: 'view' });
    expect(await kind(links.info(token))).toBe('ok');
  });
});

describe('management and audit', () => {
  it('lists links for editors, and only owners or the creator may revoke', async () => {
    const t = await trip();
    const { link } = await links.create(alice.id, { nodeId: t.folder.id, scope: 'view' });
    expect((await links.list(alice.id, t.folder.id)).map((l: ShareLink) => l.id)).toContain(
      link.id,
    );
    expect(await kind(links.list(bob.id, t.folder.id))).toBe('not_found');
    expect(await kind(links.revoke(bob.id, link.id))).toBe('not_found');
  });

  it('records creation, opening, downloads and revocation', async () => {
    const t = await trip();
    const { token, link } = await links.create(alice.id, { nodeId: t.folder.id, scope: 'view' });
    const visitor = await visit(token);
    await read((await links.openContent(visitor, t.a.id, ip)).stream.body);
    await links.revoke(alice.id, link.id, ip);
    const events = await withSystem(h.db, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(
          sql`${schema.auditEvents.details}->>'linkId' = ${link.id} or ${schema.auditEvents.actorLinkId} = ${link.id}`,
        )
        .orderBy(schema.auditEvents.at),
    );
    expect(events.map((e) => e.action)).toEqual([
      'link.created',
      'link.opened',
      'link.downloaded',
      'link.revoked',
    ]);
    expect(events.find((e) => e.action === 'link.opened')?.ip).toBe('203.0.113.7');
    // Append-only: even system code can't edit history.
    const changed = await withSystem(h.db, (tx) =>
      tx
        .update(schema.auditEvents)
        .set({ action: 'tampered' })
        .where(eq(schema.auditEvents.id, events[0]!.id))
        .returning(),
    );
    expect(changed).toEqual([]);
  });
});

describe('zip downloads', () => {
  it('contain the folder’s files with their paths, and exactly the bytes promised', async () => {
    const t = await trip();
    const { name, entries } = await files.archiveEntries(alice.id, [t.folder.id]);
    expect(name).toBe(`${t.folder.name}.zip`);
    expect(entries.map((e) => e.path).sort()).toEqual([
      `${t.folder.name}/Day 2/b.jpg`,
      `${t.folder.name}/a.jpg`,
    ]);
    const zip = zipStream(new LocalBlobStore(root), entries);
    const bytes = Buffer.concat(await zip.body.toArray());
    expect(bytes.length).toBe(await zip.size);
    expect(bytes.subarray(0, 4).toString('hex')).toBe('504b0304'); // "PK\x03\x04"
    expect(bytes.includes(Buffer.from('AAA'))).toBe(true);
    expect(bytes.includes(Buffer.from('BBB'))).toBe(true);
  });

  it('only include what the downloader may see', async () => {
    const t = await trip();
    expect(await kind(files.archiveEntries(bob.id, [t.folder.id]))).toBe('not_found');
    const { token } = await links.create(alice.id, { nodeId: t.sub.id, scope: 'view' });
    const link = await visit(token);
    const { entries } = await files.archiveEntries({ linkId: link.id }, [t.sub.id]);
    expect(entries.map((e) => e.path)).toEqual(['Day 2/b.jpg']);
  });
});
