import { constants } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, normalize, sep } from 'node:path';

export class LocalPathError extends Error {
  override name = 'LocalPathError';
}

/** Folders that hold the operating system. Storage can never go in or under these. */
const SYSTEM_TREES = [
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib32',
  '/lib64',
  '/proc',
  '/run',
  '/sbin',
  '/sys',
  '/usr',
  '/System',
  '/private/etc',
  '/private/var/db',
];
/** Top-level folders that are fine to store under, but not to use directly. */
const TOO_BROAD = [
  '/',
  '/home',
  '/Users',
  '/var',
  '/opt',
  '/mnt',
  '/media',
  '/srv',
  '/tmp',
  '/private',
  '/private/tmp',
  '/private/var',
  '/Volumes',
  '/Library',
];
/** What an unused folder may already contain (macOS adds .DS_Store; disks have lost+found). */
const HARMLESS = new Set(['.DS_Store', 'lost+found']);
/** A folder Keepbox has used: `.keepbox/`, `.nuvola/` (before the rename), or the older layout's `blobs/`. */
const KEEPBOX_MARKERS = ['.keepbox', '.nuvola', 'blobs'];

const within = (child: string, parent: string) =>
  child === parent || child.startsWith(parent === '/' ? '/' : parent + sep);

/**
 * Checks a folder an administrator wants to store files in, on the server
 * itself (CLOUD-64). Returns the folder's real path (symlinks resolved).
 *
 * - It must be an absolute path to a folder that already exists and that the
 *   server can read and write. Keepbox never creates it: the administrator
 *   creates it and sets its owner, which also confirms they meant that disk.
 * - It can't be in a system folder or be a whole top-level folder like /home.
 * - It can't overlap a folder another pool already uses.
 * - It must be empty, or be a folder Keepbox used before (reattaching it after a restore).
 * - When `allowedRoots` is set (STORAGE_LOCAL_ALLOWED_ROOTS), it must be inside one.
 */
export async function checkLocalRoot(
  input: string,
  options: { inUse?: string[]; allowedRoots?: string[]; requireEmpty?: boolean } = {},
): Promise<string> {
  const raw = input.trim();
  if (!isAbsolute(raw))
    throw new LocalPathError('Enter a full path that starts with /, like /srv/keepbox');
  let real: string;
  try {
    real = await realpath(normalize(raw));
  } catch {
    throw new LocalPathError(
      `${raw} doesn’t exist on the server. Create the folder and give the account Keepbox runs as read and write access, then try again.`,
    );
  }
  if (!(await stat(real)).isDirectory()) throw new LocalPathError(`${raw} is a file, not a folder`);

  const blocked = SYSTEM_TREES.find((t) => within(real, t));
  if (blocked) throw new LocalPathError(`${real} is inside ${blocked}, a system folder`);
  if (TOO_BROAD.includes(real))
    throw new LocalPathError(`Use a folder inside ${real}, not ${real} itself`);

  if (options.allowedRoots?.length) {
    const roots = await Promise.all(options.allowedRoots.map((r) => realpath(r).catch(() => r)));
    if (!roots.some((r) => within(real, r)))
      throw new LocalPathError(
        `This server only allows storage inside ${roots.join(', ')} (STORAGE_LOCAL_ALLOWED_ROOTS)`,
      );
  }

  for (const used of options.inUse ?? []) {
    const other = await realpath(used).catch(() => used);
    if (within(real, other) || within(other, real))
      throw new LocalPathError(`${real} overlaps ${other}, which another pool already uses`);
  }

  try {
    await access(real, constants.R_OK | constants.W_OK);
  } catch {
    throw new LocalPathError(
      `Keepbox can’t write to ${real}. Give the account it runs as read and write access.`,
    );
  }

  if (options.requireEmpty !== false) {
    const entries = await readdir(real);
    const reattach = KEEPBOX_MARKERS.some((m) => entries.includes(m));
    const foreign = reattach ? [] : entries.filter((e) => !HARMLESS.has(e));
    if (foreign.length)
      throw new LocalPathError(
        `${real} already has other things in it (${foreign.slice(0, 3).join(', ')}${foreign.length > 3 ? '…' : ''}). Use an empty folder.`,
      );
  }
  return real;
}
