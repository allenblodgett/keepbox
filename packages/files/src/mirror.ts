import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { schema, withSystem, type Database } from '@keepbox/db';
import { FORMER_INTERNAL_DIRS, INTERNAL_DIR, LocalBlobStore } from '@keepbox/storage';
import { asc, eq, sql } from 'drizzle-orm';
import type { StoragePools } from './pools.ts';

/**
 * Readable folder pools: on a folder on the server, every file also appears
 * under its real name, so the folder makes sense without Keepbox.
 *
 *   <folder>/.keepbox/               Keepbox's own data: every version, thumbnails, uploads
 *   <folder>/<space>/Files/…        the space's files and folders, as people see them
 *   <folder>/<space>/Photos/YYYY/MM/ the space's photo library, by date taken
 *
 * Each readable file is a hard link to the stored version, so it takes no
 * extra space and renames are instant. Stored data is read-only, so nothing
 * can change a version behind Keepbox's back. The copy follows Keepbox, one
 * way: it shows live files only (not the trash or older versions), and
 * Keepbox never deletes or overwrites anything it didn't put there. Changes
 * made directly in the folder are not picked up (yet); they're left alone.
 *
 * The copy is rebuilt per space and compared with what was there before (an
 * index in `.keepbox/mirror/`), so it heals itself after a crash or a missed
 * change. Database triggers mark spaces whose files changed, and the worker
 * catches up within seconds (`mirrorDirtySpaces`).
 */

interface Index {
  /** The space's folder name at the top of the pool's folder. */
  folder: string;
  /** Path inside the space's folder → the version it shows and the inode it was linked as. */
  files: Record<string, { key: string; ino: number }>;
  /** Folders inside the space's folder that Keepbox made ('' is the space's folder). */
  dirs: string[];
}

export interface MirrorResult {
  linked: number;
  removed: number;
  /** Paths where something Keepbox didn't put there was in the way, so it was left alone. */
  skipped: string[];
  /**
   * The space whose folder is still where this one's should go (it was
   * renamed and hasn't moved out yet). This space stayed where it was; run
   * both again.
   */
  waitingFor?: string;
}

const folderKey = (name: string) => name.normalize('NFC').toLowerCase();

/** Which other space's readable copy is in `folder` right now, if any (from the indexes). */
async function folderOwner(base: string, folder: string, self: string): Promise<string | null> {
  const dir = join(base, INTERNAL_DIR, 'mirror');
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith('.json') || name === `${self}.json`) continue;
    const index = await readFile(join(dir, name), 'utf8').then(
      (s) => JSON.parse(s) as Index,
      () => null,
    );
    if (index?.folder && folderKey(index.folder) === folderKey(folder)) return name.slice(0, -5);
  }
  return null;
}

const LINK_FALLBACK = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EMLINK', 'EOPNOTSUPP']);

/** A name that's safe as one path segment. Keepbox names never contain '/', but be sure. */
export function safeSegment(name: string): string {
  let s = name.replace(/[/\0]/g, '-').trim();
  if (!s || s === '.' || s === '..') s = '_';
  // Most filesystems allow 255 bytes per name: shorten, keeping the extension.
  if (Buffer.byteLength(s) > 240) {
    const ext = extname(s).slice(0, 20);
    let stem = s.slice(0, s.length - ext.length);
    while (Buffer.byteLength(stem + ext) > 240) stem = stem.slice(0, -1);
    s = stem + ext;
  }
  return s;
}

/**
 * Unique names within one folder, ignoring case (macOS and Windows disks
 * can't hold "Report.pdf" and "report.pdf" side by side): "name (2).ext".
 */
function uniqueIn(taken: Set<string>, name: string): string {
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length) || name;
  let candidate = name;
  for (let n = 2; taken.has(candidate.normalize('NFC').toLowerCase()); n++)
    candidate = ext && stem !== name ? `${stem} (${n})${ext}` : `${name} (${n})`;
  taken.add(candidate.normalize('NFC').toLowerCase());
  return candidate;
}

/** Top-level folder names for every space, unique and stable (oldest space keeps the plain name). */
async function spaceFolders(db: Database): Promise<Map<string, string>> {
  const spaces = await withSystem(db, (tx) =>
    tx
      .select({ id: schema.spaces.id, name: schema.spaces.name })
      .from(schema.spaces)
      .orderBy(asc(schema.spaces.createdAt), asc(schema.spaces.id)),
  );
  const taken = new Set([INTERNAL_DIR, ...FORMER_INTERNAL_DIRS, 'blobs']);
  const out = new Map<string, string>();
  for (const s of spaces)
    out.set(s.id, uniqueIn(taken, safeSegment(s.name).replace(/^\.+/, '') || '_'));
  return out;
}

/** What a space should look like in one pool's folder: path → stored version key. */
async function desiredLayout(db: Database, spaceId: string, poolId: string) {
  const [nodes, assets] = await withSystem(db, (tx) =>
    Promise.all([
      tx
        .select({
          id: schema.nodes.id,
          parentId: schema.nodes.parentId,
          kind: schema.nodes.kind,
          name: schema.nodes.name,
          blobKey: schema.versions.blobKey,
          pool: schema.versions.storagePool,
          modified: sql<Date>`coalesce(${schema.versions.fileModifiedAt}, ${schema.versions.createdAt})`,
        })
        .from(schema.nodes)
        .leftJoin(schema.versions, eq(schema.versions.id, schema.nodes.currentVersionId))
        .where(sql`${schema.nodes.spaceId} = ${spaceId} and ${schema.nodes.trashedAt} is null`),
      tx
        .select({
          id: schema.assets.id,
          blobKey: schema.assets.blobKey,
          pool: schema.assets.storagePool,
          originalName: schema.assets.originalName,
          takenAt: schema.assets.takenAt,
          fileModifiedAt: schema.assets.fileModifiedAt,
          createdAt: schema.assets.createdAt,
        })
        .from(schema.assets)
        .where(sql`${schema.assets.spaceId} = ${spaceId} and ${schema.assets.trashedAt} is null`)
        .orderBy(asc(schema.assets.createdAt), asc(schema.assets.id)),
    ]),
  );

  /** Path → the stored version's key and the time to show as the file's modified time. */
  const files = new Map<string, { key: string; mtime: Date }>();
  const dirs = new Set<string>();
  const holdsData =
    nodes.some((n) => n.kind === 'file' && n.pool === poolId) ||
    assets.some((a) => a.pool === poolId);
  if (!holdsData) return { files, dirs };

  // Files: walk the tree from the top, so anything under a trashed folder is left out.
  const children = new Map<string | null, typeof nodes>();
  for (const n of nodes) {
    const list = children.get(n.parentId) ?? [];
    list.push(n);
    children.set(n.parentId, list);
  }
  const walk = (parentId: string | null, at: string) => {
    const taken = new Set<string>();
    const kids = (children.get(parentId) ?? []).sort((a, b) => a.name.localeCompare(b.name));
    // Folders first, so a file never takes a folder's name.
    for (const n of [
      ...kids.filter((k) => k.kind === 'folder'),
      ...kids.filter((k) => k.kind === 'file'),
    ]) {
      const path = join(at, uniqueIn(taken, safeSegment(n.name)));
      if (n.kind === 'folder') {
        dirs.add(path);
        walk(n.id, path);
      } else if (n.blobKey && n.pool === poolId) {
        files.set(path, { key: n.blobKey, mtime: new Date(n.modified) });
      }
    }
  };
  dirs.add('');
  dirs.add('Files');
  walk(null, 'Files');

  // Photos: by the date taken, else the file's date, else when it was added.
  const takenIn = new Map<string, Set<string>>();
  for (const a of assets) {
    if (a.pool !== poolId) continue;
    const when = a.takenAt ?? a.fileModifiedAt ?? a.createdAt;
    const dir = join(
      'Photos',
      String(when.getUTCFullYear()),
      String(when.getUTCMonth() + 1).padStart(2, '0'),
    );
    const taken = takenIn.get(dir) ?? new Set<string>();
    takenIn.set(dir, taken);
    dirs.add('Photos');
    dirs.add(dirname(dir));
    dirs.add(dir);
    files.set(join(dir, uniqueIn(taken, safeSegment(a.originalName ?? a.id))), {
      key: a.blobKey,
      mtime: a.fileModifiedAt ?? when,
    });
  }
  return { files, dirs };
}

const exists = (path: string) =>
  lstat(path).then(
    (s) => s,
    () => null,
  );

/** Brings one space's readable copy in one folder pool up to date. */
export async function mirrorSpaceInPool(
  db: Database,
  store: LocalBlobStore,
  poolId: string,
  spaceId: string,
  folders?: Map<string, string>,
): Promise<MirrorResult> {
  const base = store.root;
  const indexPath = join(base, INTERNAL_DIR, 'mirror', `${spaceId}.json`);
  const index: Index | null = await readFile(indexPath, 'utf8').then(
    (s) => JSON.parse(s) as Index,
    () => null,
  );
  const folder = (folders ?? (await spaceFolders(db))).get(spaceId) ?? null;
  const { files, dirs } = folder
    ? await desiredLayout(db, spaceId, poolId)
    : { files: new Map<string, { key: string; mtime: Date }>(), dirs: new Set<string>() };
  let target = dirs.size ? folder : null;
  const result: MirrorResult = { linked: 0, removed: 0, skipped: [] };

  // The space was renamed: move its folder in one step when nothing is in the way.
  let oldFolder = index?.folder ?? null;
  if (oldFolder && target && oldFolder !== target && !(await exists(join(base, target)))) {
    await rename(join(base, oldFolder), join(base, target)).then(
      () => (oldFolder = target),
      () => {},
    );
  }
  // Another space's copy is still in the folder this one should now use (that
  // space was renamed and hasn't moved out yet). Never put files into another
  // space's folder, where nothing would ever take them out again: stay where
  // this space is, and move once the way is clear (security review L3).
  if (target && oldFolder !== target) {
    const owner = await folderOwner(base, target, spaceId);
    if (owner) {
      result.waitingFor = owner;
      target = oldFolder;
    }
  }

  const next: Index = { folder: target ?? oldFolder ?? '', files: {}, dirs: [] };

  // 1. Take away what shouldn't be there any more, but only what Keepbox put there.
  for (const [rel, entry] of Object.entries(index?.files ?? {})) {
    const path = join(base, oldFolder!, rel);
    if (target === oldFolder && files.get(rel)?.key === entry.key) {
      next.files[rel] = entry;
      continue;
    }
    const st = await exists(path);
    if (st && st.ino === entry.ino) {
      await rm(path, { force: true });
      result.removed++;
    } else if (st) {
      result.skipped.push(join(oldFolder!, rel));
    }
  }

  // 2. Put every live file in place.
  if (target) {
    for (const dir of [...dirs].sort()) await mkdir(join(base, target, dir), { recursive: true });
    for (const [rel, { key, mtime }] of files) {
      if (next.files[rel]) {
        // Kept from last time: still the same file on disk?
        const st = await exists(join(base, target, rel));
        if (st?.ino === next.files[rel].ino) continue;
        delete next.files[rel];
      }
      const path = join(base, target, rel);
      let source: string;
      let sourceIno: number;
      try {
        source = await store.fileFor(key);
        const st = await stat(source);
        sourceIno = st.ino;
        if (st.mode & 0o222) await chmod(source, 0o444);
      } catch {
        continue; // The version's data is gone (being deleted); the next pass settles it.
      }
      const there = await exists(path);
      if (there) {
        if (there.ino === sourceIno) next.files[rel] = { key, ino: sourceIno };
        else result.skipped.push(join(target, rel));
        continue;
      }
      await mkdir(dirname(path), { recursive: true });
      try {
        await link(source, path);
        // The file's own modified time (a hard link shares it with the stored version).
        await utimes(source, mtime, mtime).catch(() => {});
        next.files[rel] = { key, ino: sourceIno };
      } catch (err) {
        if (!LINK_FALLBACK.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
        // A disk without hard links (some network mounts): a read-only copy instead.
        await copyFile(source, path);
        await utimes(path, mtime, mtime).catch(() => {});
        await chmod(path, 0o444);
        next.files[rel] = { key, ino: (await stat(path)).ino };
      }
      result.linked++;
    }
    next.dirs = [...dirs];
  }

  // 3. Remove folders Keepbox made that are no longer wanted, if nothing else is in them.
  const keep = new Set(target === oldFolder ? next.dirs : []);
  const stale = (index?.dirs ?? []).filter((d) => !keep.has(d));
  for (const dir of stale.sort((a, b) => b.length - a.length)) {
    await rmdir(join(base, oldFolder!, dir)).catch(() => {});
  }

  if (target || Object.keys(next.files).length) {
    await mkdir(dirname(indexPath), { recursive: true });
    await writeFile(`${indexPath}.tmp`, JSON.stringify(next));
    await rename(`${indexPath}.tmp`, indexPath);
  } else {
    await rm(indexPath, { force: true });
  }
  return result;
}

/** The folder pools that get a readable copy: the built-in pool when it's a folder, and every `local` pool. */
export async function folderPools(db: Database, pools: StoragePools) {
  const out: { id: string; store: LocalBlobStore }[] = [];
  if (pools.builtin instanceof LocalBlobStore) out.push({ id: 'default', store: pools.builtin });
  const rows = await withSystem(db, (tx) =>
    tx.select({ id: schema.pools.id }).from(schema.pools).where(eq(schema.pools.provider, 'local')),
  );
  for (const { id } of rows) {
    const store = await pools.store(id).catch(() => null);
    if (store instanceof LocalBlobStore) out.push({ id, store });
  }
  return out;
}

/** Brings one space up to date in every folder pool. */
export async function mirrorSpace(db: Database, pools: StoragePools, spaceId: string) {
  const folders = await spaceFolders(db);
  const total: MirrorResult = { linked: 0, removed: 0, skipped: [] };
  for (const { id, store } of await folderPools(db, pools)) {
    const r = await mirrorSpaceInPool(db, store, id, spaceId, folders);
    total.linked += r.linked;
    total.removed += r.removed;
    total.skipped.push(...r.skipped);
    if (r.waitingFor) total.waitingFor = r.waitingFor;
  }
  if (total.waitingFor) await markForMirror(db, [spaceId, total.waitingFor]);
  return total;
}

/** Marks spaces to be caught up by the next `mirrorDirtySpaces`. */
async function markForMirror(db: Database, spaceIds: string[]) {
  await withSystem(db, async (tx) => {
    for (const id of spaceIds)
      await tx.execute(sql`insert into storage.mirror_dirty (space_id) values (${id}::uuid)
        on conflict do nothing`);
  });
}

/** Marks every space for a full pass (worker start-up, or after a pool is added). */
export async function markAllSpacesForMirror(db: Database) {
  await withSystem(db, (tx) =>
    tx.execute(sql`insert into storage.mirror_dirty (space_id) select id from authz.spaces
      on conflict do nothing`),
  );
}

/**
 * When each space may be caught up again: a pass over a big space (the stash:
 * ~350k files, half a minute or more) shouldn't run back to back while an
 * import keeps changing it. After a pass, the space rests five times as long
 * as the pass took (at most ten minutes); changes meanwhile wait, not lost.
 */
const restUntil = new Map<string, number>();
const REST_FACTOR = 5;
const MAX_REST_MS = 10 * 60_000;

/**
 * Catches up spaces whose files changed. Waits a second after the first
 * change so a burst of edits is handled once, and lets big spaces rest
 * between passes. A space that fails is marked again and retried on the next
 * run.
 */
export async function mirrorDirtySpaces(
  db: Database,
  pools: StoragePools,
  options: {
    limit?: number;
    settleMs?: number;
    onError?: (spaceId: string, err: unknown) => void;
    /** Each pass that took more than five seconds, for the log. */
    onSlow?: (spaceId: string, ms: number, result: MirrorResult) => void;
  } = {},
) {
  const settle = `${Math.max(0, options.settleMs ?? 1000)} milliseconds`;
  const now = Date.now();
  const resting = [...restUntil].filter(([, until]) => until > now).map(([id]) => id);
  const rows = await withSystem(db, (tx) =>
    tx.execute<{ space_id: string }>(sql`
      delete from storage.mirror_dirty where space_id in (
        select space_id from storage.mirror_dirty
        where since <= now() - ${settle}::interval
          and not (space_id = any(${`{${resting.join(',')}}`}::uuid[]))
        order by since limit ${options.limit ?? 50})
      returning space_id`),
  );
  if (!rows.length) return { spaces: 0, linked: 0, removed: 0, skipped: 0 };
  const targets = await folderPools(db, pools);
  const totals = { spaces: rows.length, linked: 0, removed: 0, skipped: 0 };
  if (!targets.length) return totals;
  const folders = await spaceFolders(db);
  for (const { space_id: spaceId } of rows) {
    try {
      const started = Date.now();
      for (const { id, store } of targets) {
        const r = await mirrorSpaceInPool(db, store, id, spaceId, folders);
        totals.linked += r.linked;
        totals.removed += r.removed;
        totals.skipped += r.skipped.length;
        if (r.waitingFor) {
          // Let the space in the way move out first (no rest), then try again.
          restUntil.delete(r.waitingFor);
          await markForMirror(db, [r.waitingFor, spaceId]);
        }
        const ms = Date.now() - started;
        if (ms > 5_000) options.onSlow?.(spaceId, ms, r);
      }
      const took = Date.now() - started;
      restUntil.set(spaceId, Date.now() + Math.min(took * REST_FACTOR, MAX_REST_MS));
    } catch (err) {
      options.onError?.(spaceId, err);
      await withSystem(db, (tx) =>
        tx.execute(sql`insert into storage.mirror_dirty (space_id) values (${spaceId})
          on conflict do nothing`),
      );
    }
  }
  return totals;
}
