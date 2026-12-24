/**
 * Creates or removes a throwaway user for browser end-to-end tests, against
 * the database in DATABASE_URL (normally the local dev stack).
 *
 *   node --env-file=../../.env scripts/e2e-user.ts create <email> <password>
 *   node --env-file=../../.env scripts/e2e-user.ts create <email> <password> --admin
 *   node --env-file=../../.env scripts/e2e-user.ts delete <email>
 *   node --env-file=../../.env scripts/e2e-user.ts sweep
 *   node --env-file=../../.env scripts/e2e-user.ts faces <email> [count]
 *
 * Deleting removes the user's spaces (and so their files, versions and upload
 * sessions) and the stored blobs they referenced, from whichever storage pool
 * holds them. Storage pools named `e2e-…` that are left empty are removed too.
 *
 * `faces` gives the user's library synthetic faces (CLOUD-44), so face
 * features can be tested without photos of real people: one made-up person
 * in every picture but the newest, and a less certain match of them in the
 * newest (for "Is this …?"). Then it groups them, as the worker would.
 */
import { createDb, schema, withSystem } from '@keepbox/db';
import { StoragePools } from '@keepbox/files';
import { applyRegroup } from '@keepbox/media';
import { createBlobStore, storageConfigFromEnv } from '@keepbox/storage';
import { loadConfig } from '@keepbox/config';
import { eq, inArray, sql } from 'drizzle-orm';
import { createPersonalSpace } from '../src/modules/authz/spaces.ts';
import { hashPassword } from '../src/modules/identity/crypto.ts';

const [command, email, password] = process.argv.slice(2);
const admin = process.argv.includes('--admin');
if (
  (command !== 'sweep' && !email) ||
  !['create', 'delete', 'sweep', 'faces'].includes(command ?? '') ||
  (command === 'create' && !password)
) {
  console.error(
    'usage: e2e-user.ts create <email> <password> [--admin] | delete <email> | sweep | faces <email>',
  );
  process.exit(2);
}
if (command !== 'sweep' && !/@(cloud\.test|example\.test)$/.test(email!)) {
  console.error('refusing: e2e users must use a .test email domain');
  process.exit(2);
}

const config = loadConfig();
const { db, close } = createDb(config.DATABASE_URL, { max: 1 });
const pools = new StoragePools(db, createBlobStore(storageConfigFromEnv(config)), {
  appSecret: config.APP_SECRET,
});

try {
  if (command === 'create') {
    await withSystem(db, async (tx) => {
      const [u] = await tx
        .insert(schema.users)
        .values({ email: email!, displayName: admin ? 'E2E Admin' : 'E2E Tester', isAdmin: admin })
        .returning();
      await tx
        .insert(schema.passwordCredentials)
        .values({ userId: u!.id, hash: await hashPassword(password!) });
      await createPersonalSpace(tx, u!.id, admin ? 'E2E Admin' : 'E2E Tester');
    });
    console.log(`created ${email}`);
  } else if (command === 'faces') {
    // A made-up face: a fixed direction in 128-d space plus seeded noise.
    let seed = 7;
    const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const gauss = () => Math.sqrt(-2 * Math.log(rand() || 1e-9)) * Math.cos(2 * Math.PI * rand());
    const unit = (v: number[]) => {
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    };
    const base = unit(Array.from({ length: 128 }, gauss));
    const face = (noise: number) => unit(base.map((b) => b + (noise / Math.sqrt(128)) * gauss()));
    // The uncertain one: cos 0.5 to the person's direction, so its average similarity to
    // their faces (each ≈ 0.76 to it) is ≈ 0.38: worth asking about, too low to join alone.
    const uncertain = () => {
      const r = Array.from({ length: 128 }, gauss);
      const along = r.reduce((sum, x, k) => sum + x * base[k]!, 0);
      const orth = unit(r.map((x, k) => x - along * base[k]!));
      return unit(base.map((b, k) => 0.5 * b + Math.sqrt(1 - 0.25) * orth[k]!));
    };
    const result = await withSystem(db, async (tx) => {
      const [u] = await tx.select().from(schema.users).where(eq(schema.users.email, email!));
      if (!u) throw new Error(`no user ${email}`);
      const [space] = await tx
        .select()
        .from(schema.spaces)
        .where(sql`${schema.spaces.ownerUserId} = ${u.id} and ${schema.spaces.kind} = 'personal'`);
      // The newest pictures only (other tests share this account's library).
      const count = Number(process.argv[4] ?? 7);
      const assets = [
        ...(await tx.execute<{ id: string }>(sql`
          select id from media.assets where space_id = ${space!.id}::uuid and trashed_at is null
          order by created_at desc limit ${count}`)),
      ].reverse();
      if (assets.length < 6) throw new Error('needs at least 6 pictures in the library');
      for (const [i, a] of assets.entries()) {
        await tx.delete(schema.faces).where(eq(schema.faces.assetId, a.id));
        await tx.insert(schema.faces).values({
          assetId: a.id,
          spaceId: space!.id,
          boxX: 0.35,
          boxY: 0.25,
          boxW: 0.3,
          boxH: 0.4,
          landmarks: [],
          score: 0.95,
          embedding: i === assets.length - 1 ? uncertain() : face(0.85),
        });
        await tx
          .update(schema.assets)
          .set({ facesAt: new Date() })
          .where(eq(schema.assets.id, a.id));
      }
      return applyRegroup(tx, space!.id);
    });
    console.log(`seeded faces: ${JSON.stringify(result)}`);
  } else if (command === 'sweep') {
    // Leftovers the browser tests create inside the app (people added through
    // Admin → People, "E2E …" groups and team spaces), in case a run failed
    // before cleaning up after itself. Only ever touches the .test domain and
    // the E2E prefix.
    const done = await withSystem(db, async (tx) => {
      const people = await tx.execute<{ id: string }>(
        sql`select id from identity.users where email like 'e2e-person-%@cloud.test'`,
      );
      for (const { id } of people) {
        await tx.delete(schema.spaceMembers).where(eq(schema.spaceMembers.principalId, id));
        await tx.delete(schema.grants).where(eq(schema.grants.principalId, id));
        await tx.delete(schema.users).where(eq(schema.users.id, id));
      }
      const groups = await tx.execute<{ id: string }>(
        sql`select id from authz.groups where name like 'E2E %'`,
      );
      for (const { id } of groups) {
        await tx.delete(schema.spaceMembers).where(eq(schema.spaceMembers.principalId, id));
        await tx.delete(schema.grants).where(eq(schema.grants.principalId, id));
        await tx.delete(schema.groups).where(eq(schema.groups.id, id));
      }
      const spaces = await tx.execute<{ id: string }>(
        sql`delete from authz.spaces where kind = 'team' and name like 'E2E %' returning id`,
      );
      return { people: people.length, groups: groups.length, spaces: spaces.length };
    });
    console.log(`swept ${done.people} people, ${done.groups} groups, ${done.spaces} team spaces`);
  } else {
    const keys = await withSystem(db, async (tx) => {
      const [u] = await tx.select().from(schema.users).where(eq(schema.users.email, email!));
      if (!u) return [];
      const rows = await tx.execute<{ key: string; pool: string }>(sql`
        select distinct v.blob_key as key, v.storage_pool as pool from files.versions v
        join files.nodes n on n.id = v.node_id
        join authz.spaces s on s.id = n.space_id
        where s.owner_user_id = ${u.id}`);
      await tx.delete(schema.spaces).where(eq(schema.spaces.ownerUserId, u.id));
      await tx.delete(schema.users).where(eq(schema.users.id, u.id));
      const ks = rows.map((r) => r.key);
      if (ks.length) await tx.delete(schema.blobs).where(inArray(schema.blobs.key, ks));
      return [...rows];
    });
    for (const { key, pool } of keys) await (await pools.store(pool)).delete(key);
    // Pools the tests added: removed once empty (never touches other pools).
    const dropped = await withSystem(db, (tx) =>
      tx.execute<{ id: string }>(sql`
        delete from storage.pools p
        where p.id like 'e2e-%'
          and not exists (select 1 from storage.blobs b where b.storage_pool = p.id)
          and not exists (select 1 from authz.spaces s where s.storage_pool = p.id)
          and not exists (select 1 from admin.instance i where i.default_storage_pool = p.id)
        returning p.id`),
    );
    console.log(`deleted ${email}, ${keys.length} blobs and ${dropped.length} test pool(s)`);
  }
} finally {
  await close();
}
