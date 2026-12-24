import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { HttpError } from '../../http-error.ts';

/**
 * Where the Linux installer's updater lives (deploy/linux/keepbox-install.sh).
 * `state` is root's: status.json and the last update's log, readable here.
 * `inbox` is ours: a file named `now` or `check` asks keepbox-updater.service
 * (root) to update or to look for a release; a file named `auto` turns on
 * automatic updates. Only whether a file exists counts, never what's in it.
 */
export interface UpdaterDirs {
  state: string;
  inbox: string;
}

const LOG_LINES = 200;

const UpdateStatusSchema = z
  .object({
    /** False when this server wasn't installed with the Linux installer (Docker, development). */
    supported: z.boolean(),
    current: z.string().nullable(),
    latest: z.string().nullable(),
    latestPublished: z.string().nullable(),
    available: z.boolean(),
    checkedAt: z.string().nullable(),
    state: z.enum(['idle', 'checking', 'updating', 'failed']),
    message: z.string().nullable(),
    /** A request the updater hasn't picked up yet. */
    pending: z.enum(['now', 'check']).nullable(),
    auto: z.boolean(),
    /** The end of the last update's log. */
    log: z.string().nullable(),
  })
  .meta({ id: 'UpdateStatus' });

type Status = z.infer<typeof UpdateStatusSchema>;

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** Newer: a different release that isn't from an earlier day (names start YYYY.MM.DD). */
export function isNewer(candidate: string | null, current: string | null) {
  if (!candidate) return false;
  if (!current) return true;
  return candidate !== current && !(candidate.slice(0, 10) < current.slice(0, 10));
}

function currentFromRelease(): Promise<string | null> {
  // The release's RELEASE file, two folders up from apps/api.
  return readFile(join(process.cwd(), '..', '..', 'RELEASE'), 'utf8').then(
    (s) => s.trim().split('\n')[0] || null,
    () => null,
  );
}

async function readStatus(dirs: UpdaterDirs | undefined): Promise<Status> {
  const current = await currentFromRelease();
  const none: Status = {
    supported: false,
    current,
    latest: null,
    latestPublished: null,
    available: false,
    checkedAt: null,
    state: 'idle',
    message: null,
    pending: null,
    auto: false,
    log: null,
  };
  if (!dirs || !(await exists(dirs.inbox))) return none;

  const raw = await readFile(join(dirs.state, 'status.json'), 'utf8').catch(() => null);
  let file: Record<string, unknown> = {};
  try {
    file = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    file = {};
  }
  const str = (k: string) => (typeof file[k] === 'string' && file[k] !== '' ? file[k] : null);
  const state = str('state');
  const log = await readFile(join(dirs.state, 'update.log'), 'utf8').catch(() => null);
  const latest = str('latest');
  const installed = current ?? str('current');
  return {
    supported: true,
    current: installed,
    latest,
    latestPublished: str('latestPublished'),
    available: isNewer(latest, installed),
    checkedAt: str('checkedAt'),
    state: state === 'checking' || state === 'updating' || state === 'failed' ? state : 'idle',
    message: str('message'),
    pending: (await exists(join(dirs.inbox, 'now')))
      ? 'now'
      : (await exists(join(dirs.inbox, 'check')))
        ? 'check'
        : null,
    auto: await exists(join(dirs.inbox, 'auto')),
    log: log ? log.split('\n').slice(-LOG_LINES).join('\n') : null,
  };
}

/** Admin → Updates: see what's installed and what's out, update with one click. */
export function updateAdminRoutes(dirs: UpdaterDirs | undefined) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const admin = { config: { auth: 'admin' as const } };
    const tags = ['admin'];

    async function supported() {
      const status = await readStatus(dirs);
      if (!status.supported || !dirs) {
        throw new HttpError(
          409,
          'This server wasn’t installed with the Keepbox installer, so it can’t update itself. With Docker: docker compose pull && docker compose up -d',
        );
      }
      return { status, inbox: dirs.inbox };
    }

    app.get(
      '/admin/updates',
      { ...admin, schema: { tags, response: { 200: UpdateStatusSchema } } },
      () => readStatus(dirs),
    );

    app.post(
      '/admin/updates/check',
      { ...admin, schema: { tags, response: { 202: UpdateStatusSchema } } },
      async (_req, reply) => {
        const { inbox } = await supported();
        await writeFile(join(inbox, 'check'), '');
        return reply.code(202).send(await readStatus(dirs));
      },
    );

    app.post(
      '/admin/updates/install',
      { ...admin, schema: { tags, response: { 202: UpdateStatusSchema } } },
      async (_req, reply) => {
        const { status, inbox } = await supported();
        if (status.state === 'updating') throw new HttpError(409, 'An update is already running');
        await writeFile(join(inbox, 'now'), '');
        return reply.code(202).send(await readStatus(dirs));
      },
    );

    app.put(
      '/admin/updates/auto',
      {
        ...admin,
        schema: {
          tags,
          body: z.object({ enabled: z.boolean() }),
          response: { 200: UpdateStatusSchema },
        },
      },
      async (req) => {
        const { inbox } = await supported();
        const file = join(inbox, 'auto');
        if (req.body.enabled) await writeFile(file, '');
        else await rm(file, { force: true });
        return readStatus(dirs);
      },
    );

    done();
  };
}
