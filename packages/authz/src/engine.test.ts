import { randomUUID } from 'node:crypto';
import {
  createDb,
  schema,
  withPrincipal,
  withSystem,
  type DbHandle,
  type Role,
  type Tx,
} from '@keepbox/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  ACTIONS,
  authorize,
  AuthzError,
  createGroup,
  createTeamSpace,
  deleteGroup,
  deleteTeamSpace,
  listGroupMembers,
  listSpaceMembers,
  renameSpace,
  updateGroup,
  effectiveRole,
  grantAccess,
  listAccess,
  removeGroupMember,
  removeSpaceMember,
  ResourceTokens,
  revokeGrant,
  roleAllows,
  setGroupMember,
  setSpaceMember,
  setSpaceSharing,
  spaceSharing,
  type Action,
  type ResourceRef,
} from './index.ts';

let h: DbHandle;
const as = <T>(user: string, fn: (tx: Tx) => Promise<T>) => withPrincipal(h.db, user, fn);
const system = <T>(fn: (tx: Tx) => Promise<T>) => withSystem(h.db, fn);
const roleOf = (user: string, r: ResourceRef) => as(user, (tx) => effectiveRole(tx, r));

async function rejects(p: Promise<unknown>, kind: AuthzError['kind']) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, `expected AuthzError(${kind})`).toBeInstanceOf(AuthzError);
  expect((err as AuthzError).kind).toBe(kind);
}

async function rlsRejects(p: Promise<unknown>) {
  const err = (await p.then(
    () => null,
    (e: unknown) => e,
  )) as { cause?: { code?: string } } | null;
  expect(err?.cause?.code, 'expected a row-level-security violation').toBe('42501');
}

interface Person {
  id: string;
  space: string;
}
let admin: Person, alice: Person, bob: Person, carol: Person, dave: Person;

async function person(name: string, isAdmin = false): Promise<Person> {
  return system(async (tx) => {
    const [u] = await tx
      .insert(schema.users)
      .values({
        email: `${name}+${randomUUID().slice(0, 8)}@example.test`,
        displayName: name,
        isAdmin,
      })
      .returning({ id: schema.users.id });
    const [s] = await tx
      .insert(schema.spaces)
      .values({ kind: 'personal', name: `${name}'s files`, ownerUserId: u!.id })
      .returning({ id: schema.spaces.id });
    await tx
      .insert(schema.spaceMembers)
      .values({ spaceId: s!.id, principalType: 'user', principalId: u!.id, role: 'owner' });
    return { id: u!.id, space: s!.id };
  });
}

const folder = (owner: Person, name: string, parentId?: string) =>
  as(owner.id, async (tx) => {
    const [n] = await tx
      .insert(schema.nodes)
      .values({ spaceId: owner.space, kind: 'folder', name, ...(parentId && { parentId }) })
      .returning({ id: schema.nodes.id });
    return { type: 'files.node', id: n!.id } as const;
  });

beforeAll(async () => {
  h = createDb(inject('databaseUrl'), { max: 6 });
  admin = await person('admin', true);
  alice = await person('alice');
  bob = await person('bob');
  carol = await person('carol');
  dave = await person('dave');
});
afterAll(() => h.close());

describe('permission matrix', () => {
  it('is cumulative from viewer to owner', () => {
    const roles: Role[] = ['viewer', 'commenter', 'editor', 'owner'];
    for (const [action, min] of Object.entries(ACTIONS) as [Action, Role][]) {
      const allowed = roles.filter((r) => roleAllows(r, action));
      expect(allowed[0], action).toBe(min);
      expect(allowed).toEqual(roles.slice(roles.indexOf(min)));
      expect(roleAllows(null, action)).toBe(false);
    }
  });
});

describe('effective role', () => {
  it('is owner in your own space and nothing in anyone else’s', async () => {
    const f = await folder(alice, 'Private');
    expect(await roleOf(alice.id, f)).toBe('owner');
    expect(await roleOf(bob.id, f)).toBeNull();
  });

  it('inherits folder grants into every descendant, taking the strongest role', async () => {
    const top = await folder(alice, 'Projects');
    const mid = await folder(alice, 'Q4', top.id);
    const leaf = await folder(alice, 'Drafts', mid.id);
    await as(alice.id, (tx) => grantAccess(tx, top, { type: 'user', id: bob.id }, 'viewer'));
    await as(alice.id, (tx) => grantAccess(tx, mid, { type: 'user', id: bob.id }, 'editor'));
    expect(await roleOf(bob.id, top)).toBe('viewer');
    expect(await roleOf(bob.id, mid)).toBe('editor');
    expect(await roleOf(bob.id, leaf)).toBe('editor');
  });

  it('ignores expired grants', async () => {
    const f = await folder(alice, 'Expiring');
    await system((tx) =>
      tx.insert(schema.grants).values({
        resourceType: 'files.node',
        resourceId: f.id,
        principalType: 'user',
        principalId: bob.id,
        role: 'viewer',
        expiresAt: new Date(Date.now() - 1000),
      }),
    );
    expect(await roleOf(bob.id, f)).toBeNull();
  });

  it('agrees with row-level security on what is visible', async () => {
    const f = await folder(alice, 'Agreement');
    for (const user of [alice, bob, carol]) {
      const role = await roleOf(user.id, f);
      const rows = await as(user.id, (tx) =>
        tx.select().from(schema.nodes).where(eq(schema.nodes.id, f.id)),
      );
      expect(rows.length === 1, `user ${user.id}`).toBe(role !== null);
    }
  });
});

describe('authorize', () => {
  it('hides resources from people with no access (404, not 403)', async () => {
    const f = await folder(alice, 'Secret');
    await rejects(
      as(bob.id, (tx) => authorize(tx, 'view', f)),
      'not_found',
    );
  });

  it('refuses actions above the caller’s role (403)', async () => {
    const f = await folder(alice, 'Read only');
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'viewer'));
    await expect(as(bob.id, (tx) => authorize(tx, 'view', f))).resolves.toBe('viewer');
    await rejects(
      as(bob.id, (tx) => authorize(tx, 'edit', f)),
      'forbidden',
    );
  });
});

describe('sharing', () => {
  it('cannot give more access than you have', async () => {
    const f = await folder(alice, 'Escalation');
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'editor'));
    await as(bob.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'editor'));
    await rejects(
      as(bob.id, (tx) => grantAccess(tx, f, { type: 'user', id: dave.id }, 'owner')),
      'forbidden',
    );
    expect(await roleOf(carol.id, f)).toBe('editor');
    expect(await roleOf(dave.id, f)).toBeNull();
  });

  it('needs at least editor to share, and is invisible to strangers', async () => {
    const f = await folder(alice, 'Viewer cannot share');
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'viewer'));
    await rejects(
      as(bob.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'viewer')),
      'forbidden',
    );
    await rejects(
      as(dave.id, (tx) => grantAccess(tx, f, { type: 'user', id: dave.id }, 'owner')),
      'not_found',
    );
  });

  it('only owners can reduce someone’s existing access', async () => {
    const f = await folder(alice, 'Downgrade');
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'editor'));
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'editor'));
    await rejects(
      as(bob.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'viewer')),
      'forbidden',
    );
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'viewer'));
    expect(await roleOf(carol.id, f)).toBe('viewer');
  });

  it('validates grantees and expiry', async () => {
    const f = await folder(alice, 'Validation');
    await rejects(
      as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: randomUUID() }, 'viewer')),
      'invalid',
    );
    await rejects(
      as(alice.id, (tx) =>
        grantAccess(tx, f, { type: 'user', id: bob.id }, 'viewer', {
          expiresAt: new Date(Date.now() - 1),
        }),
      ),
      'invalid',
    );
  });

  it('cannot be bypassed with direct SQL in user context', async () => {
    const f = await folder(alice, 'Direct SQL');
    await rlsRejects(
      as(bob.id, (tx) =>
        tx.insert(schema.grants).values({
          resourceType: 'files.node',
          resourceId: f.id,
          principalType: 'user',
          principalId: bob.id,
          role: 'owner',
        }),
      ),
    );
    // Even the owner can't write grants without going through the engine.
    await rlsRejects(
      as(alice.id, (tx) =>
        tx.insert(schema.grants).values({
          resourceType: 'files.node',
          resourceId: f.id,
          principalType: 'user',
          principalId: bob.id,
          role: 'viewer',
        }),
      ),
    );
  });

  it('lets people see only the grants that apply to them', async () => {
    const f = await folder(alice, 'Grant privacy');
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'viewer'));
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'viewer'));
    const seenByBob = await as(bob.id, (tx) =>
      tx.select().from(schema.grants).where(eq(schema.grants.resourceId, f.id)),
    );
    expect(seenByBob.map((g) => g.principalId)).toEqual([bob.id]);
  });

  it('lists who has access for editors, with names, but not for viewers', async () => {
    const f = await folder(alice, 'Who has access');
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'editor'));
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'viewer'));
    const list = await as(bob.id, (tx) => listAccess(tx, f));
    expect(list.map((e) => [e.name, e.role, e.source])).toEqual([
      ['alice', 'owner', 'space'],
      ['bob', 'editor', 'grant'],
      ['carol', 'viewer', 'grant'],
    ]);
    await rejects(
      as(carol.id, (tx) => listAccess(tx, f)),
      'forbidden',
    );
  });
});

describe('revocation', () => {
  const grantIdFor = (resourceId: string, principalId: string) =>
    system(async (tx) => {
      const [g] = await tx
        .select()
        .from(schema.grants)
        .where(
          and(eq(schema.grants.resourceId, resourceId), eq(schema.grants.principalId, principalId)),
        );
      return g!.id;
    });

  it('takes effect on the very next query and announces the change', async () => {
    const f = await folder(alice, 'Revocable');
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'viewer'));
    expect(await roleOf(bob.id, f)).toBe('viewer');
    await as(alice.id, async (tx) => revokeGrant(tx, await grantIdFor(f.id, bob.id)));
    expect(await roleOf(bob.id, f)).toBeNull();

    const events = await system((tx) =>
      tx.select().from(schema.outbox).where(eq(schema.outbox.type, 'authz.access.changed@v1')),
    );
    const forThis = events.filter((e) => (e.payload as { resourceId: string }).resourceId === f.id);
    expect(forThis).toHaveLength(2); // grant + revoke
  });

  it('is allowed for owners, the person who shared, and the grantee leaving', async () => {
    const f = await folder(alice, 'Who may revoke');
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'editor'));
    await as(bob.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'viewer'));
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: dave.id }, 'editor'));

    // Dave is an editor but didn't share with carol.
    await rejects(
      as(dave.id, async (tx) => revokeGrant(tx, await grantIdFor(f.id, carol.id))),
      'forbidden',
    );
    // Bob shared with carol, so bob may revoke it.
    await as(bob.id, async (tx) => revokeGrant(tx, await grantIdFor(f.id, carol.id)));
    // Dave may leave.
    await as(dave.id, async (tx) => revokeGrant(tx, await grantIdFor(f.id, dave.id)));
    // The owner may revoke anyone.
    await as(alice.id, async (tx) => revokeGrant(tx, await grantIdFor(f.id, bob.id)));
    for (const u of [bob, carol, dave]) expect(await roleOf(u.id, f)).toBeNull();
  });
});

describe('team spaces', () => {
  it('give members their role across the space, managed only by owners', async () => {
    const space = await as(alice.id, (tx) => createTeamSpace(tx, 'Marketing'));
    const ref = { type: 'authz.space', id: space } as const;
    expect(await roleOf(alice.id, ref)).toBe('owner');

    await as(alice.id, (tx) => setSpaceMember(tx, space, { type: 'user', id: bob.id }, 'editor'));
    expect(await roleOf(bob.id, ref)).toBe('editor');
    await rejects(
      as(bob.id, (tx) => setSpaceMember(tx, space, { type: 'user', id: carol.id }, 'viewer')),
      'forbidden',
    );
    await rejects(
      as(dave.id, (tx) => setSpaceMember(tx, space, { type: 'user', id: dave.id }, 'owner')),
      'not_found',
    );

    const doc = await as(bob.id, async (tx) => {
      const [n] = await tx
        .insert(schema.nodes)
        .values({ spaceId: space, kind: 'file', name: 'plan.md' })
        .returning({ id: schema.nodes.id });
      return { type: 'files.node', id: n!.id } as const;
    });
    expect(await roleOf(alice.id, doc)).toBe('owner');

    await as(alice.id, (tx) => removeSpaceMember(tx, space, bob.id));
    expect(await roleOf(bob.id, doc)).toBeNull();
  });

  it('always keep at least one owner', async () => {
    const space = await as(alice.id, (tx) => createTeamSpace(tx, 'Solo'));
    await rejects(
      as(alice.id, (tx) => removeSpaceMember(tx, space, alice.id)),
      'invalid',
    );
    await rejects(
      as(alice.id, (tx) => setSpaceMember(tx, space, { type: 'user', id: alice.id }, 'editor')),
      'invalid',
    );
    await as(alice.id, (tx) => setSpaceMember(tx, space, { type: 'user', id: bob.id }, 'owner'));
    await as(alice.id, (tx) => removeSpaceMember(tx, space, alice.id)); // leaving is fine now
    expect(await roleOf(alice.id, { type: 'authz.space', id: space })).toBeNull();
  });

  it('keep personal spaces private: no members can be added', async () => {
    await rejects(
      as(alice.id, (tx) => setSpaceMember(tx, alice.space, { type: 'user', id: bob.id }, 'viewer')),
      'invalid',
    );
  });

  it('are only listed to their members, and membership can’t be forged', async () => {
    const space = await as(alice.id, (tx) => createTeamSpace(tx, 'Hidden'));
    const bobSees = await as(bob.id, (tx) => tx.select().from(schema.spaces));
    expect(bobSees.map((s) => s.id)).not.toContain(space);
    expect(bobSees.map((s) => s.id)).toContain(bob.space);
    await rlsRejects(
      as(bob.id, (tx) =>
        tx
          .insert(schema.spaceMembers)
          .values({ spaceId: space, principalType: 'user', principalId: bob.id, role: 'owner' }),
      ),
    );
  });
});

describe('groups', () => {
  it('are created by admins and managed by admins or group managers', async () => {
    await rejects(
      as(alice.id, (tx) => createGroup(tx, `nope-${randomUUID().slice(0, 4)}`)),
      'forbidden',
    );
    const group = await as(admin.id, (tx) => createGroup(tx, `design-${randomUUID().slice(0, 4)}`));
    await as(admin.id, (tx) => setGroupMember(tx, group.id, alice.id, 'manager'));
    await as(alice.id, (tx) => setGroupMember(tx, group.id, bob.id));
    await rejects(
      as(bob.id, (tx) => setGroupMember(tx, group.id, carol.id)),
      'forbidden',
    );
  });

  it('grant and remove access through membership immediately', async () => {
    const group = await as(admin.id, (tx) =>
      createGroup(tx, `readers-${randomUUID().slice(0, 4)}`),
    );
    const f = await folder(alice, 'For the group');
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'group', id: group.id }, 'viewer'));
    expect(await roleOf(carol.id, f)).toBeNull();
    await as(admin.id, (tx) => setGroupMember(tx, group.id, carol.id));
    expect(await roleOf(carol.id, f)).toBe('viewer');
    await as(carol.id, (tx) => removeGroupMember(tx, group.id, carol.id)); // members may leave
    expect(await roleOf(carol.id, f)).toBeNull();
  });

  it('show each user only their own memberships', async () => {
    const group = await as(admin.id, (tx) =>
      createGroup(tx, `private-${randomUUID().slice(0, 4)}`),
    );
    await as(admin.id, (tx) => setGroupMember(tx, group.id, alice.id));
    await as(admin.id, (tx) => setGroupMember(tx, group.id, bob.id));
    const seen = await as(bob.id, (tx) =>
      tx.select().from(schema.groupMembers).where(eq(schema.groupMembers.groupId, group.id)),
    );
    expect(seen.map((m) => m.userId)).toEqual([bob.id]);
  });
});

describe('photo albums', () => {
  it('sharing an album exposes its photos as viewer, and only those', async () => {
    await system((tx) =>
      tx
        .insert(schema.blobs)
        .values(['in', 'out'].map((key) => ({ key, sizeBytes: 1, sha256: 'a'.repeat(64) })))
        .onConflictDoNothing(),
    );
    const { album, inside, outside } = await as(alice.id, async (tx) => {
      const asset = (key: string) => ({
        spaceId: alice.space,
        kind: 'photo' as const,
        blobKey: key,
        sizeBytes: 1,
        // A library holds each content once, so each photo needs its own.
        sha256: (key === 'in' ? 'a' : 'b').repeat(64),
        mimeType: 'image/jpeg',
      });
      const [a, b] = await tx
        .insert(schema.assets)
        .values([asset('in'), asset('out')])
        .returning({ id: schema.assets.id });
      const [al] = await tx
        .insert(schema.albums)
        .values({ spaceId: alice.space, title: 'Trip' })
        .returning({ id: schema.albums.id });
      await tx.insert(schema.albumItems).values({ albumId: al!.id, assetId: a!.id });
      return { album: al!.id, inside: a!.id, outside: b!.id };
    });
    await as(alice.id, (tx) =>
      grantAccess(tx, { type: 'media.album', id: album }, { type: 'user', id: bob.id }, 'viewer'),
    );
    expect(await roleOf(bob.id, { type: 'media.asset', id: inside })).toBe('viewer');
    expect(await roleOf(bob.id, { type: 'media.asset', id: outside })).toBeNull();
  });
});

describe('resource tokens (previews, realtime)', () => {
  const tokens = new ResourceTokens('t'.repeat(40));

  it('are only minted after authorization', async () => {
    const f = await folder(alice, 'Preview me');
    await rejects(
      as(bob.id, (tx) => tokens.mint(tx, 'preview', f)),
      'not_found',
    );
    const { token, claims } = await as(alice.id, (tx) => tokens.mint(tx, 'preview', f));
    expect(claims).toMatchObject({ sub: alice.id, rid: f.id, act: 'preview', role: 'owner' });
    expect(tokens.verify(token, { resource: f, action: 'preview' })?.sub).toBe(alice.id);
  });

  it('are bound to one resource and action, expire, and can’t be forged', async () => {
    const f = await folder(alice, 'Bound');
    const other = await folder(alice, 'Other');
    const { token } = await as(alice.id, (tx) => tokens.mint(tx, 'preview', f, 1));
    expect(tokens.verify(token, { resource: other, action: 'preview' })).toBeNull();
    expect(tokens.verify(token, { resource: f, action: 'edit' })).toBeNull();
    expect(
      new ResourceTokens('x'.repeat(40)).verify(token, { resource: f, action: 'preview' }),
    ).toBeNull();

    const [v, body, sig] = token.split('.');
    const forged = JSON.parse(Buffer.from(body!, 'base64url').toString()) as { sub: string };
    forged.sub = bob.id; // claim to be someone else
    expect(forged.sub).not.toBe(alice.id);
    const tampered = [v, Buffer.from(JSON.stringify(forged)).toString('base64url'), sig].join('.');
    expect(tokens.verify(tampered, { resource: f, action: 'preview' })).toBeNull();

    await new Promise((r) => setTimeout(r, 1100));
    expect(tokens.verify(token, { resource: f, action: 'preview' })).toBeNull();
  });
});

describe('workspace management (CLOUD-42)', () => {
  const actions = async (resourceId: string) =>
    (
      await system((tx) =>
        tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.resourceId, resourceId)),
      )
    ).map((e) => e.action);

  it('lets owners and administrators rename and manage a team space, and audits it', async () => {
    const space = await as(alice.id, (tx) => createTeamSpace(tx, 'Field notes'));
    await as(alice.id, (tx) => setSpaceMember(tx, space, { type: 'user', id: bob.id }, 'editor'));
    // An editor can't rename; an administrator who isn't a member can.
    await rejects(
      as(bob.id, (tx) => renameSpace(tx, space, 'Mine now')),
      'forbidden',
    );
    await as(admin.id, (tx) => renameSpace(tx, space, 'Field notes 2026'));
    await as(admin.id, (tx) => setSpaceMember(tx, space, { type: 'user', id: carol.id }, 'viewer'));
    const members = await as(bob.id, (tx) => listSpaceMembers(tx, space));
    expect(members.map((m) => [m.name, m.role])).toEqual([
      ['alice', 'owner'],
      ['bob', 'editor'],
      ['carol', 'viewer'],
    ]);
    await rejects(
      as(dave.id, (tx) => listSpaceMembers(tx, space)),
      'not_found',
    );
    expect(await actions(space)).toEqual(
      expect.arrayContaining(['space.created', 'space.member.set', 'space.renamed']),
    );
  });

  it('deletes a team space with its shares, only for owners and administrators', async () => {
    const space = await as(alice.id, (tx) => createTeamSpace(tx, 'Scratch'));
    await as(alice.id, (tx) => setSpaceMember(tx, space, { type: 'user', id: bob.id }, 'editor'));
    await rejects(
      as(bob.id, (tx) => deleteTeamSpace(tx, space)),
      'forbidden',
    );
    await as(alice.id, (tx) => deleteTeamSpace(tx, space));
    expect(await roleOf(alice.id, { type: 'authz.space', id: space })).toBeNull();
    expect(await actions(space)).toContain('space.deleted');
    await rejects(
      as(alice.id, (tx) => deleteTeamSpace(tx, alice.space)),
      'invalid',
    );
  });

  it('lets administrators rename and delete groups, never orphaning a space', async () => {
    const g = await as(admin.id, (tx) => createGroup(tx, `Crew ${randomUUID().slice(0, 4)}`));
    await as(admin.id, (tx) => setGroupMember(tx, g.id, bob.id));
    await rejects(
      as(bob.id, (tx) => updateGroup(tx, g.id, { name: 'Nope' })),
      'forbidden',
    );
    const renamed = await as(admin.id, (tx) =>
      updateGroup(tx, g.id, { name: `${g.name} (2026)`, description: 'The film crew' }),
    );
    expect(renamed.description).toBe('The film crew');
    expect(
      (await as(bob.id, (tx) => listGroupMembers(tx, g.id))).map((m) => m.displayName),
    ).toEqual(['bob']);
    await rejects(
      as(carol.id, (tx) => listGroupMembers(tx, g.id)),
      'not_found',
    );

    // The group owns a space alone: deleting it is refused until there's another owner.
    const space = await as(alice.id, (tx) => createTeamSpace(tx, 'Crew space'));
    await as(alice.id, (tx) => setSpaceMember(tx, space, { type: 'group', id: g.id }, 'owner'));
    await as(alice.id, (tx) => removeSpaceMember(tx, space, alice.id));
    await rejects(
      as(admin.id, (tx) => deleteGroup(tx, g.id)),
      'invalid',
    );
    await as(admin.id, (tx) => setSpaceMember(tx, space, { type: 'user', id: alice.id }, 'owner'));
    await as(admin.id, (tx) => deleteGroup(tx, g.id));
    expect(await roleOf(bob.id, { type: 'authz.space', id: space })).toBeNull();
    expect(await actions(g.id)).toEqual(
      expect.arrayContaining(['group.created', 'group.updated', 'group.deleted']),
    );
  });
});

describe('sharing rules (CLOUD-66)', () => {
  const rules = (set: Partial<typeof schema.instance.$inferInsert>) =>
    system((tx) => tx.update(schema.instance).set(set));
  const allOn = {
    personalLinks: true,
    personalShares: true,
    teamLinks: true,
    teamShares: true,
  };
  const teamFolder = async (owner: Person, name: string) => {
    const space = await as(owner.id, (tx) => createTeamSpace(tx, name));
    const f = await as(owner.id, async (tx) => {
      const [n] = await tx
        .insert(schema.nodes)
        .values({ spaceId: space, kind: 'folder', name: 'Shared' })
        .returning({ id: schema.nodes.id });
      return { type: 'files.node', id: n!.id } as const;
    });
    return { space, f };
  };

  it('start off in new team spaces until an owner turns them on', async () => {
    const { space, f } = await teamFolder(alice, 'Rules: opt in');
    const before = await as(alice.id, (tx) => spaceSharing(tx, space));
    expect(before.shares).toEqual({ installation: true, space: false, allowed: false });
    expect(before.links.allowed).toBe(false);
    await rejects(
      as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'viewer')),
      'forbidden',
    );

    await as(alice.id, (tx) => setSpaceSharing(tx, space, { shares: true }));
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'viewer'));
    expect(await roleOf(bob.id, f)).toBe('viewer');
  });

  it('pause existing shares while off and restore them when on again', async () => {
    const { space, f } = await teamFolder(alice, 'Rules: pause');
    await as(alice.id, (tx) => setSpaceSharing(tx, space, { shares: true }));
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'editor'));

    await as(alice.id, (tx) => setSpaceSharing(tx, space, { shares: false }));
    expect(await roleOf(bob.id, f)).toBeNull();
    const visible = await as(bob.id, (tx) =>
      tx.select().from(schema.nodes).where(eq(schema.nodes.id, f.id)),
    );
    expect(visible).toHaveLength(0);
    const entry = (await as(alice.id, (tx) => listAccess(tx, f))).find(
      (e) => e.principalId === bob.id,
    );
    expect(entry?.suspended).toBe(true);

    await as(alice.id, (tx) => setSpaceSharing(tx, space, { shares: true }));
    expect(await roleOf(bob.id, f)).toBe('editor');
  });

  it('are changed only by space owners and administrators', async () => {
    const { space } = await teamFolder(alice, 'Rules: who');
    await as(alice.id, (tx) => setSpaceMember(tx, space, { type: 'user', id: bob.id }, 'editor'));
    await rejects(
      as(bob.id, (tx) => setSpaceSharing(tx, space, { links: true })),
      'forbidden',
    );
    await rejects(
      as(carol.id, (tx) => setSpaceSharing(tx, space, { links: true })),
      'not_found',
    );
    const after = await as(admin.id, (tx) => setSpaceSharing(tx, space, { links: true }));
    expect(after.links.allowed).toBe(true);
    // Personal spaces have no switches of their own.
    await rejects(
      as(alice.id, (tx) => setSpaceSharing(tx, alice.space, { links: false })),
      'invalid',
    );
    // Nor can anyone write them directly: row-level security matches no rows.
    const written = await as(alice.id, (tx) =>
      tx
        .update(schema.spaceSharing)
        .set({ shares: true })
        .where(eq(schema.spaceSharing.spaceId, space))
        .returning(),
    );
    expect(written).toHaveLength(0);
    expect((await as(alice.id, (tx) => spaceSharing(tx, space))).shares.space).toBe(false);
  });

  it('let administrators override team spaces, which owners cannot turn back on', async () => {
    const { space, f } = await teamFolder(alice, 'Rules: admin');
    await as(alice.id, (tx) => setSpaceSharing(tx, space, { shares: true }));
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'viewer'));
    try {
      await rules({ teamShares: false });
      expect(await roleOf(bob.id, f)).toBeNull();
      await rejects(
        as(alice.id, (tx) => setSpaceSharing(tx, space, { shares: true })),
        'forbidden',
      );
      // Turning it off is always allowed.
      await as(alice.id, (tx) => setSpaceSharing(tx, space, { links: false }));
    } finally {
      await rules(allOn);
    }
    expect(await roleOf(bob.id, f)).toBe('viewer');
  });

  it('for personal files are set by administrators alone', async () => {
    const f = await folder(alice, 'Rules: personal');
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'viewer'));
    try {
      await rules({ personalShares: false });
      expect(await roleOf(carol.id, f)).toBeNull();
      expect(await roleOf(alice.id, f)).toBe('owner');
      await rejects(
        as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: dave.id }, 'viewer')),
        'forbidden',
      );
      const personal = await as(alice.id, (tx) => spaceSharing(tx, alice.space));
      expect(personal.shares).toEqual({ installation: false, space: true, allowed: false });
    } finally {
      await rules(allOn);
    }
    expect(await roleOf(carol.id, f)).toBe('viewer');
  });
});

describe('re-sharing (security review M1)', () => {
  const grantOf = (resourceId: string, principalId: string) =>
    system(async (tx) => {
      const [g] = await tx
        .select()
        .from(schema.grants)
        .where(
          and(eq(schema.grants.resourceId, resourceId), eq(schema.grants.principalId, principalId)),
        );
      return g!;
    });

  it('doesn’t let an editor take over someone else’s share and then revoke it', async () => {
    const f = await folder(alice, 'Takeover');
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'editor'));
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'editor'));
    // Re-sharing with the same role works, but the share stays alice's.
    await as(bob.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'editor'));
    const g = await grantOf(f.id, carol.id);
    expect(g.grantedBy).toBe(alice.id);
    await rejects(
      as(bob.id, (tx) => revokeGrant(tx, g.id)),
      'forbidden',
    );
    expect(await roleOf(carol.id, f)).toBe('editor');
  });

  it('doesn’t let an editor shorten an existing share, only extend it', async () => {
    const f = await folder(alice, 'Expiry');
    const later = new Date(Date.now() + 7 * 86_400_000);
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: bob.id }, 'editor'));
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'viewer'));
    // Permanent → expiring is a reduction.
    await rejects(
      as(bob.id, (tx) =>
        grantAccess(tx, f, { type: 'user', id: carol.id }, 'viewer', { expiresAt: later }),
      ),
      'forbidden',
    );
    // Upgrading keeps the original sharer and can't add an expiry either.
    await rejects(
      as(bob.id, (tx) =>
        grantAccess(tx, f, { type: 'user', id: carol.id }, 'editor', { expiresAt: later }),
      ),
      'forbidden',
    );
    await as(bob.id, (tx) => grantAccess(tx, f, { type: 'user', id: carol.id }, 'editor'));
    const g = await grantOf(f.id, carol.id);
    expect([g.role, g.grantedBy, g.expiresAt]).toEqual(['editor', alice.id, null]);

    // An expiring share may be extended, not shortened.
    await as(alice.id, (tx) =>
      grantAccess(tx, f, { type: 'user', id: dave.id }, 'viewer', { expiresAt: later }),
    );
    await rejects(
      as(bob.id, (tx) =>
        grantAccess(tx, f, { type: 'user', id: dave.id }, 'viewer', {
          expiresAt: new Date(Date.now() + 60_000),
        }),
      ),
      'forbidden',
    );
    const further = new Date(Date.now() + 30 * 86_400_000);
    await as(bob.id, (tx) =>
      grantAccess(tx, f, { type: 'user', id: dave.id }, 'viewer', { expiresAt: further }),
    );
    expect((await grantOf(f.id, dave.id)).expiresAt?.getTime()).toBe(further.getTime());
    // Owners still decide freely.
    await as(alice.id, (tx) =>
      grantAccess(tx, f, { type: 'user', id: dave.id }, 'viewer', { expiresAt: later }),
    );
    expect((await grantOf(f.id, dave.id)).expiresAt?.getTime()).toBe(later.getTime());
  });
});

describe('shares outlive nobody’s access (security review M2)', () => {
  const teamFolder = (owner: Person, spaceId: string, name: string) =>
    as(owner.id, async (tx) => {
      const [n] = await tx
        .insert(schema.nodes)
        .values({ spaceId, kind: 'folder', name })
        .returning({ id: schema.nodes.id });
      return { type: 'files.node', id: n!.id } as const;
    });
  /** A public link as the sharing module makes one (it lives in @keepbox/files). */
  const makeLink = (by: Person, f: { id: string }, spaceId: string) =>
    system(async (tx) => {
      const [l] = await tx
        .insert(schema.links)
        .values({
          resourceType: 'files.node',
          resourceId: f.id,
          spaceId,
          scope: 'edit',
          tokenHash: randomUUID(),
          createdBy: by.id,
        })
        .returning();
      await tx.insert(schema.grants).values({
        resourceType: 'files.node',
        resourceId: f.id,
        principalType: 'link',
        principalId: l!.id,
        role: 'editor',
        grantedBy: by.id,
      });
      return l!;
    });
  const linkState = (id: string) =>
    system(async (tx) => {
      const [l] = await tx.select().from(schema.links).where(eq(schema.links.id, id));
      const grants = await tx.select().from(schema.grants).where(eq(schema.grants.principalId, id));
      return { revoked: l!.revokedAt !== null, grants: grants.length };
    });
  const sharingOn = (spaceId: string) =>
    as(alice.id, (tx) => setSpaceSharing(tx, spaceId, { links: true, shares: true }));

  it('removes what a member shared when they leave the space, and what was shared on from it', async () => {
    const owner = await person('owner');
    const contractor = await person('contractor');
    const second = await person('second');
    const third = await person('third');
    const space = await as(owner.id, (tx) => createTeamSpace(tx, 'Agency'));
    await as(owner.id, (tx) => setSpaceSharing(tx, space, { links: true, shares: true }));
    await as(owner.id, (tx) =>
      setSpaceMember(tx, space, { type: 'user', id: contractor.id }, 'editor'),
    );
    const f = await teamFolder(owner, space, 'Client work');
    await as(contractor.id, (tx) => grantAccess(tx, f, { type: 'user', id: second.id }, 'editor'));
    await as(second.id, (tx) => grantAccess(tx, f, { type: 'user', id: third.id }, 'viewer'));
    const link = await makeLink(contractor, f, space);
    // The owner's own share is untouched.
    await as(owner.id, (tx) => grantAccess(tx, f, { type: 'user', id: alice.id }, 'viewer'));

    await as(owner.id, (tx) => removeSpaceMember(tx, space, contractor.id));
    expect(await roleOf(second.id, f)).toBeNull();
    expect(await roleOf(third.id, f)).toBeNull(); // shared on by someone who lost access
    expect(await linkState(link.id)).toEqual({ revoked: true, grants: 0 });
    expect(await roleOf(alice.id, f)).toBe('viewer');
    const audit = await system((tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.resourceId, f.id)),
    );
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['share.revoked', 'link.revoked']),
    );
  });

  it('keeps shares the person can still make, and handles a lowered role and revoked grant', async () => {
    const sharer = await person('sharer');
    const friend = await person('friend');
    const other = await person('other');
    const f = await folder(alice, 'Nested');
    const sub = await folder(alice, 'Sub', f.id);
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'user', id: sharer.id }, 'editor'));
    await as(alice.id, (tx) => grantAccess(tx, sub, { type: 'user', id: sharer.id }, 'editor'));
    await as(sharer.id, (tx) => grantAccess(tx, f, { type: 'user', id: friend.id }, 'viewer'));
    await as(sharer.id, (tx) => grantAccess(tx, sub, { type: 'user', id: other.id }, 'viewer'));

    // Losing the folder grant: the share on the folder goes, the one on Sub
    // (still shareable through its own grant) stays.
    const [g] = await system((tx) =>
      tx
        .select()
        .from(schema.grants)
        .where(and(eq(schema.grants.resourceId, f.id), eq(schema.grants.principalId, sharer.id))),
    );
    await as(alice.id, (tx) => revokeGrant(tx, g!.id));
    expect(await roleOf(friend.id, f)).toBeNull();
    expect(await roleOf(other.id, sub)).toBe('viewer');

    // Lowered to viewer on Sub: can't share any more, so that share goes too.
    await as(alice.id, (tx) => grantAccess(tx, sub, { type: 'user', id: sharer.id }, 'viewer'));
    expect(await roleOf(other.id, sub)).toBeNull();
  });

  it('removes what someone shared through a group when they leave the group', async () => {
    const member = await person('member');
    const guest = await person('guest');
    const group = await as(admin.id, (tx) => createGroup(tx, `Designers ${randomUUID()}`));
    await as(admin.id, (tx) => setGroupMember(tx, group.id, member.id));
    const f = await folder(alice, 'Group reshare');
    await as(alice.id, (tx) => grantAccess(tx, f, { type: 'group', id: group.id }, 'editor'));
    await as(member.id, (tx) => grantAccess(tx, f, { type: 'user', id: guest.id }, 'viewer'));
    expect(await roleOf(guest.id, f)).toBe('viewer');
    await as(admin.id, (tx) => removeGroupMember(tx, group.id, member.id));
    expect(await roleOf(guest.id, f)).toBeNull();
  });

  it('suspends what a disabled person shared until they are enabled again', async () => {
    const sharer = await person('disabled-sharer');
    const friend = await person('friend2');
    const space = await as(alice.id, (tx) => createTeamSpace(tx, 'Suspensions'));
    await sharingOn(space);
    await as(alice.id, (tx) =>
      setSpaceMember(tx, space, { type: 'user', id: sharer.id }, 'editor'),
    );
    const f = await teamFolder(alice, space, 'Shared');
    await as(sharer.id, (tx) => grantAccess(tx, f, { type: 'user', id: friend.id }, 'viewer'));
    const setStatus = (status: 'active' | 'disabled') =>
      system((tx) => tx.update(schema.users).set({ status }).where(eq(schema.users.id, sharer.id)));

    await setStatus('disabled');
    expect(await roleOf(friend.id, f)).toBeNull();
    const list = await as(alice.id, (tx) => listAccess(tx, f));
    expect(list.find((e) => e.principalId === friend.id)?.suspended).toBe(true);
    const [active] = await system((tx) =>
      tx.execute<{ ok: boolean }>(sql`select authz.grantor_active(${sharer.id}::uuid) as ok`),
    );
    expect(active?.ok).toBe(false);

    await setStatus('active');
    expect(await roleOf(friend.id, f)).toBe('viewer');
  });
});

describe('space names', () => {
  it('follow the file name rules', async () => {
    for (const bad of [
      'a/b',
      'a\\b',
      '.',
      '..',
      'tab\there',
      'evil\u202Etxt.exe',
      'zero\u200Bwidth',
      ' ',
    ]) {
      await rejects(
        as(alice.id, (tx) => createTeamSpace(tx, bad)),
        'invalid',
      );
    }
    const space = await as(alice.id, (tx) => createTeamSpace(tx, '  Q3: plans  '));
    await rejects(
      as(alice.id, (tx) => renameSpace(tx, space, '../up')),
      'invalid',
    );
    await as(alice.id, (tx) => renameSpace(tx, space, 'Family 👨‍👩‍👧'));
  });
});
