#!/usr/bin/env node
/**
 * Copies a folder tree into Keepbox through its API, for moving in from another
 * cloud (export or sync the old account to a folder first, e.g. with rclone).
 *
 *   node scripts/import-folder.mjs --server https://keepbox.example.com --token <token> \
 *     [--into "Imported/From ownCloud"] [--space <space id>] [--jobs 4] <folder>
 *
 * - The token is an access token with `files:write` (Settings → Access tokens),
 *   made by the person whose files these become. They go into that person's
 *   own space unless --space names another one they can edit.
 * - Folders are created as needed. A file that's already there with the same
 *   size is skipped, so an interrupted import can simply be run again; one
 *   with a different size becomes a new version.
 * - Each file keeps its modified time from the folder (shown as "Modified").
 * - If the server is briefly away (a restart or an update: no connection, or
 *   502/503/504), each request waits and retries, backing off, for up to ten
 *   minutes before that file counts as failed.
 * - Files are streamed from disk, so memory stays small (well under 200 MB)
 *   however big they are. For a very large import, running it per top-level
 *   folder under a memory cap keeps the server safe even so, e.g.
 *   `systemd-run --wait --pty -p MemoryMax=3G -p MemorySwapMax=0 node …`.
 * - Hidden files (.DS_Store and the like) and symlinks are left out.
 * - At the end it prints totals (files and bytes in the folder, copied, already
 *   there, failed) to compare with the source.
 */
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    server: { type: 'string' },
    token: { type: 'string', default: process.env.KEEPBOX_TOKEN },
    into: { type: 'string', default: '' },
    space: { type: 'string' },
    jobs: { type: 'string', default: '4' },
  },
});
const source = positionals[0];
if (!values.server || !values.token || !source) {
  console.error(
    'usage: import-folder.mjs --server URL --token TOKEN [--into PATH] [--space ID] [--jobs N] <folder>',
  );
  process.exit(2);
}
const base = `${values.server.replace(/\/+$/, '')}/api/v1`;
const auth = { authorization: `Bearer ${values.token}` };

const UNAVAILABLE = new Set([502, 503, 504]);
const GIVE_UP_MS = 10 * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let waitingSince = 0;

/** Runs a request, retrying with backoff while the server is unreachable or restarting. */
async function patiently(request) {
  let waited = 0;
  for (let wait = 2_000; ; wait = Math.min(wait * 2, 60_000)) {
    let res = null;
    let error = null;
    try {
      res = await request();
      if (!UNAVAILABLE.has(res.status)) {
        waitingSince = 0;
        return res;
      }
    } catch (err) {
      error = err; // no connection
    }
    if (waited >= GIVE_UP_MS) {
      if (error) throw error;
      return res;
    }
    if (!waitingSince) {
      waitingSince = Date.now();
      console.error(
        `\nThe server isn't answering (${error ? (error.cause?.code ?? error.message) : res.status}); waiting and retrying…`,
      );
    }
    await sleep(wait);
    waited += wait;
  }
}

/**
 * PUTs a file, streamed from disk. Not fetch: undici buffers a streamed request
 * body, which for a 10 GB video means 10 GB of memory. Answers like fetch's
 * Response, as far as patiently() and the callers look.
 */
function putFile(url, path, headers) {
  return new Promise((resolvePut, reject) => {
    const target = new URL(url);
    const req = (target.protocol === 'https:' ? httpsRequest : httpRequest)(
      target,
      { method: 'PUT', headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolvePut({
            status: res.statusCode,
            ok: res.statusCode >= 200 && res.statusCode < 300,
            text: () => Promise.resolve(body),
          });
        });
      },
    );
    req.on('error', reject);
    // A failed read ends the request too. After an early answer (an error,
    // say) this rejection is ignored: the answer is what counts.
    pipeline(createReadStream(path), req).catch(reject);
  });
}

async function api(method, path, body) {
  const res = await patiently(() =>
    fetch(base + path, {
      method,
      headers: { ...auth, ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    }),
  );
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

const spaceId =
  values.space ??
  (await api('GET', '/spaces')).find((s) => s.kind === 'personal')?.id ??
  (() => {
    throw new Error('No personal space for this token; pass --space');
  })();

/** Children of a folder, by name (cached: the import is the only writer that matters here). */
const listings = new Map();
async function children(parentId) {
  const key = parentId ?? 'root';
  if (!listings.has(key)) {
    const list = await api('GET', `/files?spaceId=${spaceId}&parentId=${key}`);
    listings.set(key, new Map(list.map((n) => [n.name, n])));
  }
  return listings.get(key);
}

async function folder(parentId, name) {
  const kids = await children(parentId);
  const existing = kids.get(name);
  if (existing) {
    if (existing.kind !== 'folder') throw new Error(`“${name}” is a file, not a folder`);
    return existing.id;
  }
  const created = await api('POST', '/files/folders', { spaceId, parentId, name });
  kids.set(name, created);
  return created.id;
}

let target = null;
for (const part of values.into.split('/').filter(Boolean)) target = await folder(target, part);

const totals = { uploaded: 0, skipped: 0, failed: 0, bytes: 0 };
const queue = [];

async function walk(dir, parentId) {
  const entries = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => !e.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) await walk(path, await folder(parentId, e.name));
    else if (e.isFile()) {
      const st = await stat(path);
      queue.push({ path, parentId, name: e.name, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
}

async function upload({ path, parentId, name, size, mtimeMs }) {
  const existing = (await children(parentId)).get(name);
  if (existing?.kind === 'file' && existing.size === size) {
    totals.skipped++;
    return;
  }
  const qs = new URLSearchParams({
    spaceId,
    parentId: parentId ?? 'root',
    name,
    onConflict: 'version',
    ...(mtimeMs > 0 && { modifiedAt: String(Math.round(mtimeMs)) }),
  });
  // A fresh read of the file for every attempt.
  const res = await patiently(() =>
    putFile(`${base}/files/content?${qs}`, path, {
      ...auth,
      'content-type': 'application/octet-stream',
      'content-length': String(size),
    }),
  );
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  totals.uploaded++;
  totals.bytes += size;
}

const started = Date.now();
await walk(resolve(source), target);
const sourceBytes = queue.reduce((n, f) => n + f.size, 0);
console.log(
  `${queue.length} files (${(sourceBytes / 1e9).toFixed(2)} GB) to copy into ${values.into || 'the top level'}`,
);

let next = 0;
let done = 0;
const report = () =>
  process.stdout.write(
    `\r${done}/${queue.length} files, ${(totals.bytes / 1e9).toFixed(2)} GB uploaded, ${totals.skipped} already there, ${totals.failed} failed`,
  );
await Promise.all(
  Array.from({ length: Math.max(1, Number(values.jobs)) }, async () => {
    while (next < queue.length) {
      const item = queue[next++];
      try {
        await upload(item);
      } catch (err) {
        totals.failed++;
        console.error(`\n${item.path}: ${err.message}`);
      }
      done++;
      report();
    }
  }),
);
console.log(`\nDone in ${Math.round((Date.now() - started) / 1000)} s.`);
console.log(
  [
    `In the folder:  ${queue.length} files, ${sourceBytes} bytes (${(sourceBytes / 1e9).toFixed(2)} GB)`,
    `Copied:         ${totals.uploaded} files, ${totals.bytes} bytes`,
    `Already there:  ${totals.skipped} files`,
    `Failed:         ${totals.failed} files`,
  ].join('\n'),
);
process.exit(totals.failed ? 1 : 0);
