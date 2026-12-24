import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema, withSystem } from '@keepbox/db';
import { S3BlobStore } from '@keepbox/storage';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  type Harness,
} from '../../../test/harness.ts';

const env = process.env;
const haveS3 = env.KEEPBOX_SKIP_S3_TESTS !== '1' && !!env.S3_ENDPOINT && !!env.S3_ACCESS_KEY_ID;

let h: Harness;
let admin: string;
let alice: { token: string; space: string };

const garage = (extra: Record<string, unknown> = {}) => ({
  provider: 'garage',
  endpoint: env.S3_ENDPOINT,
  region: env.S3_REGION ?? 'garage',
  bucket: env.TEST_S3_FILES_BUCKET ?? 'cloud-test-files',
  forcePathStyle: true,
  accessKeyId: env.S3_ACCESS_KEY_ID,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  ...extra,
});

beforeAll(async () => {
  h = await createHarness();
  admin = (await createAdmin(h)).token;
  const { email } = await createUser(h, admin, 'alice');
  const token = (await login(h, email)).token;
  const spaces = (await call(h, 'GET', '/spaces', { token })).json<
    { id: string; kind: string }[]
  >();
  alice = { token, space: spaces.find((s) => s.kind === 'personal')!.id };
});
afterAll(() => h.close());

describe('admin storage', () => {
  it('is for administrators only', async () => {
    expect((await call(h, 'GET', '/admin/storage', { token: alice.token })).statusCode).toBe(403);
    expect(
      (await call(h, 'POST', '/admin/storage/pools', { token: alice.token, body: { id: 'x' } }))
        .statusCode,
    ).toBe(403);
  });

  it('shows the built-in pool as the default', async () => {
    const res = (await call(h, 'GET', '/admin/storage', { token: admin })).json<{
      defaultPool: string;
      pools: { id: string; builtin: boolean; isDefault: boolean }[];
    }>();
    expect(res.defaultPool).toBe('default');
    expect(res.pools.find((p) => p.id === 'default')).toMatchObject({
      builtin: true,
      isDefault: true,
    });
  });

  it('refuses to edit or remove the built-in pool’s connection', async () => {
    expect(
      (
        await call(h, 'PATCH', '/admin/storage/pools/default', {
          token: admin,
          body: { bucket: 'x-other' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await call(h, 'DELETE', '/admin/storage/pools/default', { token: admin })).statusCode,
    ).toBe(400);
  });

  it('validates provider requirements before connecting', async () => {
    const res = await call(h, 'POST', '/admin/storage/test', {
      token: admin,
      body: {
        provider: 'r2',
        region: 'auto',
        bucket: 'photos',
        accessKeyId: 'a',
        secretAccessKey: 'b',
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ title: string }>().title).toContain('endpoint');
  });
});

describe.skipIf(!haveS3)('admin storage with Garage', () => {
  const id = `garage-${randomUUID().slice(0, 6)}`;

  afterAll(async () => {
    const bucket = new S3BlobStore({
      endpoint: env.S3_ENDPOINT!,
      region: env.S3_REGION ?? 'garage',
      bucket: env.TEST_S3_FILES_BUCKET ?? 'cloud-test-files',
      accessKeyId: env.S3_ACCESS_KEY_ID!,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
      forcePathStyle: true,
    });
    for await (const o of bucket.list('blobs/')) await bucket.delete(o.key);
    bucket.destroy();
  });

  it('tests a connection without saving anything, and explains failures', async () => {
    const good = (
      await call(h, 'POST', '/admin/storage/test', { token: admin, body: garage() })
    ).json<{ ok: boolean; steps: { step: string }[] }>();
    expect(good.ok).toBe(true);
    expect(good.steps.map((s) => s.step)).toEqual(['list', 'write', 'read', 'multipart', 'delete']);

    const bad = (
      await call(h, 'POST', '/admin/storage/test', {
        token: admin,
        body: garage({ secretAccessKey: 'wrong' }),
      })
    ).json<{ ok: boolean; steps: { ok: boolean; error?: string }[] }>();
    expect(bad.ok).toBe(false);
    expect(bad.steps.at(-1)!.error).toBeTruthy();
  });

  it('only saves a pool whose connection test passes, and never stores or returns the secret in the clear', async () => {
    const rejected = await call(h, 'POST', '/admin/storage/pools', {
      token: admin,
      body: { id, name: 'Garage', ...garage({ secretAccessKey: 'wrong' }) },
    });
    expect(rejected.statusCode).toBe(422);
    expect(rejected.json<{ steps: unknown[] }>().steps.length).toBeGreaterThan(0);

    const created = await call(h, 'POST', '/admin/storage/pools', {
      token: admin,
      body: { id, name: 'Garage', ...garage() },
    });
    expect(created.statusCode).toBe(201);

    const listing = await call(h, 'GET', '/admin/storage', { token: admin });
    expect(listing.body).not.toContain(env.S3_SECRET_ACCESS_KEY!);
    const pool = listing
      .json<{ pools: { id: string; accessKeyHint: string; lastCheck: { ok: boolean } }[] }>()
      .pools.find((p) => p.id === id)!;
    expect(pool.accessKeyHint).toBe(env.S3_ACCESS_KEY_ID!.slice(-4));
    expect(pool.lastCheck.ok).toBe(true);

    const [row] = await withSystem(h.db.db, (tx) =>
      tx.select().from(schema.pools).where(eq(schema.pools.id, id)),
    );
    expect(row!.credentials).not.toContain(env.S3_SECRET_ACCESS_KEY!);
    expect(JSON.stringify(row!.settings)).not.toContain(env.S3_SECRET_ACCESS_KEY!);
  });

  it('routes a space’s new uploads to the pool', async () => {
    expect(
      (
        await call(h, 'PUT', `/admin/storage/spaces/${alice.space}`, {
          token: admin,
          body: { poolId: id },
        })
      ).statusCode,
    ).toBe(200);
    const up = await h.app.inject({
      method: 'PUT',
      url: `/api/v1/files/content?spaceId=${alice.space}&name=routed.txt`,
      headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'text/plain' },
      payload: 'stored in garage',
    });
    expect(up.statusCode).toBe(201);
    const { version } = up.json<{ version: { id: string } }>();
    const [v] = await withSystem(h.db.db, (tx) =>
      tx.select().from(schema.versions).where(eq(schema.versions.id, version.id)),
    );
    expect(v!.storagePool).toBe(id);
    const spaces = (await call(h, 'GET', '/admin/storage/spaces', { token: admin })).json<
      { id: string; storagePool: string | null; usedBytes: number }[]
    >();
    expect(spaces.find((s) => s.id === alice.space)).toMatchObject({ storagePool: id });
  });

  it('protects pools that hold data', async () => {
    // Moving a pool with files to another bucket would strand them.
    expect(
      (
        await call(h, 'PATCH', `/admin/storage/pools/${id}`, {
          token: admin,
          body: { bucket: 'cloud-test' },
        })
      ).statusCode,
    ).toBe(409);
    // Renaming and rotating the secret are fine (and re-tested).
    const rotated = await call(h, 'PATCH', `/admin/storage/pools/${id}`, {
      token: admin,
      body: { name: 'Garage (archive)', secretAccessKey: env.S3_SECRET_ACCESS_KEY },
    });
    expect(rotated.statusCode).toBe(200);
    expect(
      (await call(h, 'DELETE', `/admin/storage/pools/${id}`, { token: admin })).statusCode,
    ).toBe(409);
  });

  it('switches the default, refuses to pause it, and records it all in the audit log', async () => {
    expect(
      (await call(h, 'PUT', '/admin/storage/default', { token: admin, body: { poolId: id } }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await call(h, 'PATCH', `/admin/storage/pools/${id}`, {
          token: admin,
          body: { acceptingWrites: false },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await call(h, 'PUT', '/admin/storage/default', {
          token: admin,
          body: { poolId: 'default' },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await call(h, 'PUT', `/admin/storage/spaces/${alice.space}`, {
          token: admin,
          body: { poolId: null },
        })
      ).statusCode,
    ).toBe(200);

    const events = await withSystem(h.db.db, (tx) => tx.select().from(schema.auditEvents));
    const actions = events.map((e) => e.action);
    for (const a of [
      'storage.pool.created',
      'storage.pool.updated',
      'storage.space.routed',
      'storage.default.changed',
    ]) {
      expect(actions).toContain(a);
    }
    expect(JSON.stringify(events)).not.toContain(env.S3_SECRET_ACCESS_KEY!);
  });
});

describe('admin storage: folders on the server', () => {
  const folder = () => mkdtempSync(join(tmpdir(), 'keepbox-local-pool-'));
  const add = (body: Record<string, unknown>) =>
    call(h, 'POST', '/admin/storage/pools', {
      token: admin,
      body: {
        id: `local-${randomUUID().slice(0, 8)}`,
        name: 'Local disk',
        provider: 'local',
        ...body,
      },
    });
  const problem = (res: { json: <T>() => T }) => res.json<{ title: string }>().title;

  it('explains what is wrong with a folder before saving it', async () => {
    const relative = await add({ path: 'data/here' });
    expect(relative.statusCode).toBe(400);
    expect(problem(relative)).toMatch(/full path/);

    const missing = await add({ path: join(tmpdir(), `keepbox-missing-${randomUUID()}`) });
    expect(missing.statusCode).toBe(400);
    expect(problem(missing)).toMatch(/doesn’t exist/);

    const system = await add({ path: '/etc' });
    expect(system.statusCode).toBe(400);
    expect(problem(system)).toMatch(/system folder/);

    const broad = await add({ path: '/tmp' });
    expect(broad.statusCode).toBe(400);

    const busy = folder();
    writeFileSync(join(busy, 'notes.txt'), 'mine');
    const notEmpty = await add({ path: busy });
    expect(notEmpty.statusCode).toBe(400);
    expect(problem(notEmpty)).toMatch(/notes\.txt/);

    // Inside the built-in pool's folder would mix two pools' files.
    const builtin = (await call(h, 'GET', '/admin/storage', { token: admin }))
      .json<{
        pools: { id: string; path: string | null }[];
      }>()
      .pools.find((p) => p.id === 'default')!.path!;
    const nested = join(builtin, `nested-${randomUUID()}`);
    mkdirSync(nested);
    const overlap = await add({ path: nested });
    expect(overlap.statusCode).toBe(400);
    expect(problem(overlap)).toMatch(/overlaps/);
  });

  it('stores a space’s new uploads in the folder, with no keys to manage', async () => {
    const path = folder();
    const id = `local-${randomUUID().slice(0, 8)}`;
    const created = await call(h, 'POST', '/admin/storage/pools', {
      token: admin,
      body: { id, name: 'Local disk', provider: 'local', path },
    });
    expect(created.statusCode).toBe(201);
    const listed = (await call(h, 'GET', '/admin/storage', { token: admin }))
      .json<{
        pools: {
          id: string;
          provider: string;
          path: string | null;
          accessKeyHint: string | null;
        }[];
      }>()
      .pools.find((p) => p.id === id);
    expect(listed).toMatchObject({
      provider: 'local',
      path: realpathSync(path),
      accessKeyHint: null,
    });

    // A second pool can't share the folder.
    const shared = await add({ path });
    expect(shared.statusCode).toBe(400);

    const { email } = await createUser(h, admin, `local-${randomUUID().slice(0, 6)}`);
    const token = (await login(h, email)).token;
    const space = (await call(h, 'GET', '/spaces', { token }))
      .json<{ id: string; kind: string }[]>()
      .find((s) => s.kind === 'personal')!.id;
    await call(h, 'PUT', `/admin/storage/spaces/${space}`, { token: admin, body: { poolId: id } });
    const up = await h.app.inject({
      method: 'PUT',
      url: `/api/v1/files/content?spaceId=${space}&name=on-disk.txt`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
      payload: 'stored on this server',
    });
    expect(up.statusCode).toBe(201);
    const { version } = up.json<{ version: { id: string } }>();
    const [v] = await withSystem(h.db.db, (tx) =>
      tx.select().from(schema.versions).where(eq(schema.versions.id, version.id)),
    );
    expect(v!.storagePool).toBe(id);
    expect(readFileSync(join(path, '.keepbox', v!.blobKey), 'utf8')).toBe('stored on this server');

    // Its folder is fixed once it holds files; renaming and re-testing still work.
    const moved = await call(h, 'PATCH', `/admin/storage/pools/${id}`, {
      token: admin,
      body: { path: folder() },
    });
    expect(moved.statusCode).toBe(409);
    const recheck = await call(h, 'PATCH', `/admin/storage/pools/${id}`, {
      token: admin,
      body: { name: 'Local disk (fast)', path },
    });
    expect(recheck.statusCode).toBe(200);
    const asBucket = await call(h, 'PATCH', `/admin/storage/pools/${id}`, {
      token: admin,
      body: { provider: 'minio', bucket: 'x-other' },
    });
    expect(asBucket.statusCode).toBe(400);
    await call(h, 'PUT', `/admin/storage/spaces/${space}`, {
      token: admin,
      body: { poolId: null },
    });
  });
});
