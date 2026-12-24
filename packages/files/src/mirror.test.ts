import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createDb, schema, withSystem, type DbHandle } from '@keepbox/db';
import { LocalBlobStore } from '@keepbox/storage';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { FilesService, mirrorDirtySpaces, mirrorSpace, StoragePools } from './index.ts';

let h: DbHandle;
let root: string;
let pools: StoragePools;
let files: FilesService;
let user: { id: string; space: string };
let spaceName: string;

const body = (s: string) => Readable.from([Buffer.from(s)]);
const upload = (name: string, content: string, parentId: string | null = null) =>
  files.upload(user.id, {
    spaceId: user.space,
    parentId,
    name,
    body: body(content),
    contentType: 'text/plain',
  });
/** A path inside the space's readable folder. */
const onDisk = (...parts: string[]) => join(root, spaceName, ...parts);
const mirror = () => mirrorSpace(h.db, pools, user.space);

beforeAll(async () => {
  h = createDb(inject('databaseUrl'));
  root = mkdtempSync(join(tmpdir(), 'keepbox-mirror-'));
  pools = new StoragePools(h.db, new LocalBlobStore(root), { ttlMs: 0 });
  files = new FilesService(h.db, pools);
  spaceName = `Mirror ${randomUUID().slice(0, 8)}`;
  await withSystem(h.db, async (tx) => {
    const [u] = await tx
      .insert(schema.users)
      .values({ email: `mirror+${randomUUID().slice(0, 8)}@example.test`, displayName: 'Mirror' })
      .returning();
    const [s] = await tx
      .insert(schema.spaces)
      .values({ kind: 'personal', name: spaceName, ownerUserId: u!.id })
      .returning();
    await tx
      .insert(schema.spaceMembers)
      .values({ spaceId: s!.id, principalType: 'user', principalId: u!.id, role: 'owner' });
    user = { id: u!.id, space: s!.id };
  });
});
afterAll(() => h.close());

describe('readable folder pools', () => {
  let docs: string;
  let report: string;

  it('shows files and folders under their real names, sharing the stored data', async () => {
    report = (await upload('Report.txt', 'first draft')).node.id;
    docs = (await files.createFolder(user.id, { spaceId: user.space, parentId: null }, 'Docs')).id;
    await upload('notes.txt', 'in a folder', docs);
    await files.createFolder(user.id, { spaceId: user.space, parentId: null }, 'Empty');
    await mirror();

    expect(readFileSync(onDisk('Files', 'Report.txt'), 'utf8')).toBe('first draft');
    expect(readFileSync(onDisk('Files', 'Docs', 'notes.txt'), 'utf8')).toBe('in a folder');
    expect(statSync(onDisk('Files', 'Empty')).isDirectory()).toBe(true);
    // A hard link to the stored version: no extra space, and read-only.
    const st = statSync(onDisk('Files', 'Report.txt'));
    expect(st.nlink).toBe(2);
    expect(st.mode & 0o222).toBe(0);
    // Keepbox's own data is out of the way.
    expect(existsSync(join(root, '.keepbox', 'blobs'))).toBe(true);
    expect(existsSync(join(root, 'blobs'))).toBe(false);
  });

  it('follows renames, moves, new versions and the trash', async () => {
    await files.rename(user.id, report, 'Final report.txt');
    await files.saveVersion(user.id, report, body('final'), { contentType: 'text/plain' });
    const notes = (await files.list(user.id, { spaceId: user.space, parentId: docs })).find(
      (n) => n.name === 'notes.txt',
    )!;
    await files.move(user.id, notes.id, null);
    await files.trash(user.id, docs);
    await mirror();

    expect(existsSync(onDisk('Files', 'Report.txt'))).toBe(false);
    expect(readFileSync(onDisk('Files', 'Final report.txt'), 'utf8')).toBe('final');
    expect(readFileSync(onDisk('Files', 'notes.txt'), 'utf8')).toBe('in a folder');
    expect(existsSync(onDisk('Files', 'Docs'))).toBe(false);

    await files.restore(user.id, docs);
    await mirror();
    expect(statSync(onDisk('Files', 'Docs')).isDirectory()).toBe(true);
  });

  it('gives readable files their original modified time', async () => {
    const taken = new Date(Date.UTC(2018, 2, 1, 9, 0));
    await files.upload(user.id, {
      spaceId: user.space,
      parentId: null,
      name: 'dated.txt',
      body: body('from 2018'),
      contentType: 'text/plain',
      fileModifiedAt: taken,
    });
    await mirror();
    expect(statSync(onDisk('Files', 'dated.txt')).mtime.getTime()).toBe(taken.getTime());
  });

  it('never removes or overwrites anything it didn’t put there', async () => {
    writeFileSync(onDisk('Files', 'mine.txt'), 'added by hand');
    writeFileSync(onDisk('Files', 'clash.txt'), 'also by hand');
    await upload('clash.txt', 'uploaded to Keepbox');
    const result = await mirror();

    expect(readFileSync(onDisk('Files', 'mine.txt'), 'utf8')).toBe('added by hand');
    expect(readFileSync(onDisk('Files', 'clash.txt'), 'utf8')).toBe('also by hand');
    expect(result.skipped).toContain(join(spaceName, 'Files', 'clash.txt'));
  });

  it('is kept up to date by the worker, and follows a renamed space', async () => {
    const renamed = `${spaceName} (renamed)`;
    await withSystem(h.db, (tx) =>
      tx.update(schema.spaces).set({ name: renamed }).where(eq(schema.spaces.id, user.space)),
    );
    // The change marked the space; the worker's pass picks it up.
    const marked = await withSystem(h.db, (tx) =>
      tx.execute(sql`select 1 from storage.mirror_dirty where space_id = ${user.space}`),
    );
    expect(marked.length).toBe(1);
    await mirrorDirtySpaces(h.db, pools, { settleMs: 0, limit: 1000 });

    expect(existsSync(onDisk('Files', 'Final report.txt'))).toBe(false);
    spaceName = renamed;
    expect(readFileSync(onDisk('Files', 'Final report.txt'), 'utf8')).toBe('final');
  });

  it('takes a deleted space’s files away, leaving anything else', async () => {
    await withSystem(h.db, (tx) =>
      tx.delete(schema.spaces).where(eq(schema.spaces.id, user.space)),
    );
    await mirror();
    expect(existsSync(onDisk('Files', 'Final report.txt'))).toBe(false);
    expect(readFileSync(onDisk('Files', 'mine.txt'), 'utf8')).toBe('added by hand');
  });
});

describe('older folder layout', () => {
  it('moves stored data into .keepbox on first use', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keepbox-legacy-'));
    mkdirSync(join(dir, 'blobs', 'ab'), { recursive: true });
    writeFileSync(join(dir, 'blobs', 'ab', 'ab-legacy'), 'old');
    writeFileSync(
      join(dir, 'blobs', 'ab', 'ab-legacy.meta.json'),
      JSON.stringify({
        sha256: '0'.repeat(64),
        size: 3,
        contentType: null,
        encryption: { scheme: 'none' },
      }),
    );
    const store = new LocalBlobStore(dir);
    const { body: stream } = await store.get('blobs/ab/ab-legacy');
    expect(Buffer.concat(await stream.toArray()).toString()).toBe('old');
    expect(existsSync(join(dir, 'blobs'))).toBe(false);
    expect(existsSync(join(dir, '.keepbox', 'blobs', 'ab', 'ab-legacy'))).toBe(true);
  });
});

describe('renamed spaces (security review L3)', () => {
  it('never put one space’s files into the folder another space still has', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keepbox-mirror-rename-'));
    const pool = new StoragePools(h.db, new LocalBlobStore(dir), { ttlMs: 0 });
    const svc = new FilesService(h.db, pool);
    const name = `Team ${randomUUID().slice(0, 8)}`;
    const crew = `Crew ${randomUUID().slice(0, 8)}`;
    const owner = await withSystem(h.db, async (tx) => {
      const [u] = await tx
        .insert(schema.users)
        .values({ email: `l3+${randomUUID().slice(0, 8)}@example.test`, displayName: 'L3' })
        .returning();
      return u!.id;
    });
    // Two spaces with the same name: the older gets "Team", the newer "Team (2)".
    const space = async (n: string) =>
      withSystem(h.db, async (tx) => {
        const [s] = await tx.insert(schema.spaces).values({ kind: 'team', name: n }).returning();
        await tx
          .insert(schema.spaceMembers)
          .values({ spaceId: s!.id, principalType: 'user', principalId: owner, role: 'owner' });
        return s!.id;
      });
    const a = await space(name);
    const b = await space(name);
    const put = (spaceId: string, file: string) =>
      svc.upload(owner, { spaceId, parentId: null, name: file, body: body(file) });
    await put(a, 'a.txt');
    await put(b, 'b.txt');
    await mirrorSpace(h.db, pool, a);
    await mirrorSpace(h.db, pool, b);
    expect(existsSync(join(dir, name, 'Files', 'a.txt'))).toBe(true);
    expect(existsSync(join(dir, `${name} (2)`, 'Files', 'b.txt'))).toBe(true);

    // A is renamed, so B's folder becomes "Team", but A hasn't moved out yet.
    await withSystem(h.db, (tx) =>
      tx.update(schema.spaces).set({ name: crew }).where(eq(schema.spaces.id, a)),
    );
    const waiting = await mirrorSpace(h.db, pool, b);
    expect(waiting.waitingFor).toBe(a);
    expect(existsSync(join(dir, name, 'Files', 'b.txt'))).toBe(false);
    expect(existsSync(join(dir, `${name} (2)`, 'Files', 'b.txt'))).toBe(true);

    // Once A has moved, B follows, and A's folder holds only A's files.
    await mirrorSpace(h.db, pool, a);
    const settled = await mirrorSpace(h.db, pool, b);
    expect(settled.waitingFor).toBeUndefined();
    expect(existsSync(join(dir, crew, 'Files', 'a.txt'))).toBe(true);
    expect(existsSync(join(dir, crew, 'Files', 'b.txt'))).toBe(false);
    expect(readFileSync(join(dir, name, 'Files', 'b.txt'), 'utf8')).toBe('b.txt');
    expect(existsSync(join(dir, `${name} (2)`))).toBe(false);
  });
});
