import { schema, withSystem, type Database, type Tx } from '@keepbox/db';
import { BUILTIN_POOL, type StoragePoolRow, type StoragePools } from '@keepbox/files';
import {
  checkLocalRoot,
  LocalBlobStore,
  LocalPathError,
  openSecret,
  presetFor,
  probeStore,
  PROVIDER_PRESETS,
  S3_PROVIDERS,
  sealSecret,
  type ProbeResult,
  type S3PoolSettings,
} from '@keepbox/storage';
import { and, asc, eq, ilike, or, sql } from 'drizzle-orm';
import { realpath } from 'node:fs/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requestMeta, requireAuth } from '../../auth.ts';
import { badRequest, conflict, notFound } from '../../http-error.ts';

const ProbeSchema = z.object({
  ok: z.boolean(),
  steps: z.array(
    z.object({
      step: z.enum(['list', 'write', 'read', 'multipart', 'delete']),
      ok: z.boolean(),
      ms: z.number(),
      error: z.string().optional(),
    }),
  ),
});

const PoolSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    provider: z.enum(['builtin', 'local', ...S3_PROVIDERS]),
    builtin: z.boolean(),
    /** The folder on the server, for local pools (and the built-in pool when it is local). */
    path: z.string().nullable(),
    endpoint: z.string().nullable(),
    region: z.string().nullable(),
    bucket: z.string().nullable(),
    forcePathStyle: z.boolean(),
    serverSideEncryption: z.boolean(),
    accessKeyHint: z.string().nullable(),
    acceptingWrites: z.boolean(),
    isDefault: z.boolean(),
    usage: z.object({ objects: z.number(), bytes: z.number(), spaces: z.number() }),
    lastCheck: z
      .object({ at: z.iso.datetime(), ok: z.boolean(), error: z.string().nullable() })
      .nullable(),
  })
  .meta({ id: 'StoragePool' });

/** Connection settings an admin enters. Secrets are write-only. */
const ConnectionSchema = z.object({
  provider: z.enum(['local', ...S3_PROVIDERS]),
  /** Folder on the server, for `local` pools. */
  path: z.string().trim().min(1).max(1000).optional(),
  endpoint: z
    .url({ protocol: /^https?$/, error: 'Endpoint must be an http(s) URL' })
    .max(500)
    .nullable()
    .optional(),
  region: z.string().trim().min(1).max(64).optional(),
  bucket: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'Not a valid bucket name')
    .optional(),
  forcePathStyle: z.boolean().default(false),
  serverSideEncryption: z.boolean().default(false),
  accessKeyId: z.string().trim().min(1).max(256).optional(),
  secretAccessKey: z.string().min(1).max(512).optional(),
});
type Connection = z.infer<typeof ConnectionSchema>;

const s3SettingsOf = (c: Connection): S3PoolSettings => ({
  ...(c.endpoint && { endpoint: c.endpoint.replace(/\/+$/, '') }),
  region: c.region!,
  bucket: c.bucket!,
  forcePathStyle: c.forcePathStyle,
  serverSideEncryption: c.serverSideEncryption,
});

function assertProvider(c: Connection) {
  if (c.provider === 'local') {
    if (!c.path) throw badRequest('Enter the folder on the server to store files in');
    return;
  }
  if (!c.bucket) throw badRequest('Enter the bucket name');
  if (!c.region) throw badRequest('Enter the bucket’s region');
  const preset = presetFor(c.provider);
  if (preset.endpoint === 'required' && !c.endpoint)
    throw badRequest(`${preset.label} needs an endpoint URL`);
  if (c.serverSideEncryption && !preset.supportsSse) {
    throw badRequest(
      `${preset.label} doesn’t support SSE-S3 requests; leave encryption off (most encrypt at rest anyway)`,
    );
  }
}

async function audit(
  tx: Tx,
  request: FastifyRequest,
  action: string,
  details: Record<string, unknown>,
  spaceId?: string,
) {
  await tx.insert(schema.auditEvents).values({
    action,
    actorUserId: requireAuth(request).user.id,
    resourceType: spaceId ? 'authz.space' : 'storage.pool',
    resourceId: spaceId ?? null,
    details,
    ip: requestMeta(request).ip,
  });
}

/**
 * Admin → Storage (CLOUD-38): S3-compatible pools with sealed credentials,
 * folders on the server itself,
 * connection tests, the installation default, and per-space routing.
 */
export function storageAdminRoutes(
  db: Database,
  pools: StoragePools,
  appSecret: string,
  /** Creates the installation row on first use, like everything else that reads it. */
  ensureInstance: () => Promise<unknown>,
  options: { allowedRoots?: string[] } = {},
) {
  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const admin = { config: { auth: 'admin' as const } };
    const tags = ['admin'];

    const load = (id: string) =>
      withSystem(db, async (tx) => {
        const [row] = await tx.select().from(schema.pools).where(eq(schema.pools.id, id));
        if (!row) throw notFound('No such storage pool');
        return row;
      });

    const credentialsOf = (row: StoragePoolRow) =>
      JSON.parse(openSecret(appSecret, row.credentials!)) as {
        accessKeyId: string;
        secretAccessKey: string;
      };

    /** The same folder typed through a symlink (e.g. /var → /private/var) is still the same folder. */
    const realFolder = (path: string) => realpath(path.trim()).catch(() => path.trim());

    const builtinRoot = () => (pools.builtin instanceof LocalBlobStore ? pools.builtin.root : null);

    /**
     * Checks a server folder for a local pool and returns its real path. The
     * folder can't overlap the built-in pool's or another local pool's.
     */
    const localRoot = async (path: string, existing?: StoragePoolRow) => {
      const others = await withSystem(db, (tx) =>
        tx.select().from(schema.pools).where(eq(schema.pools.provider, 'local')),
      );
      const inUse = [
        builtinRoot(),
        ...others
          .filter((p) => p.id !== existing?.id)
          .map((p) => (p.settings as { path?: string }).path),
      ].filter((p): p is string => !!p);
      const current = (existing?.settings as { path?: string } | undefined)?.path;
      try {
        return await checkLocalRoot(path, {
          inUse,
          allowedRoots: options.allowedRoots ?? [],
          // A pool's own folder already holds its files.
          requireEmpty: !current || (await realFolder(path)) !== current,
        });
      } catch (err) {
        if (err instanceof LocalPathError) throw badRequest(err.message);
        throw err;
      }
    };

    /**
     * Builds a candidate (not saved) pool and probes it end to end. Returns
     * the settings to save with it (a local folder's real path).
     */
    const probe = async (
      c: Connection,
      existing?: StoragePoolRow,
    ): Promise<{ result: ProbeResult; settings: Record<string, unknown> }> => {
      assertProvider(c);
      if (c.provider === 'local') {
        const path = await localRoot(c.path!, existing);
        return { result: await probeStore(new LocalBlobStore(path)), settings: { path } };
      }
      const stored = existing?.credentials ? credentialsOf(existing) : null;
      const accessKeyId = c.accessKeyId ?? stored?.accessKeyId;
      const secretAccessKey = c.secretAccessKey ?? stored?.secretAccessKey;
      if (!accessKeyId || !secretAccessKey) throw badRequest('Access key and secret are required');
      const settings = s3SettingsOf(c) as unknown as Record<string, unknown>;
      const store = pools.build({
        id: existing?.id ?? 'candidate',
        provider: c.provider,
        settings,
        credentials: sealSecret(appSecret, JSON.stringify({ accessKeyId, secretAccessKey })),
      });
      try {
        return { result: await probeStore(store), settings };
      } finally {
        (store as { destroy?: () => void }).destroy?.();
      }
    };

    const failed = (result: ProbeResult) => ({
      type: 'about:blank',
      title: `Connection test failed at “${result.steps.find((s) => !s.ok)?.step}”: ${result.steps.find((s) => !s.ok)?.error ?? 'unknown error'}`,
      status: 422,
      steps: result.steps,
    });

    app.get(
      '/admin/storage/providers',
      {
        ...admin,
        schema: { tags, summary: 'S3-compatible provider presets (local folders need none)' },
      },
      () => PROVIDER_PRESETS,
    );

    app.get(
      '/admin/storage',
      {
        ...admin,
        schema: {
          tags,
          response: { 200: z.object({ defaultPool: z.string(), pools: z.array(PoolSchema) }) },
        },
      },
      () =>
        withSystem(db, async (tx) => {
          const rows = await tx.select().from(schema.pools).orderBy(asc(schema.pools.createdAt));
          const [inst] = await tx
            .select({ pool: schema.instance.defaultStoragePool })
            .from(schema.instance);
          const usage = await tx.execute<{ pool: string; objects: number; bytes: string }>(sql`
            select storage_pool as pool, count(*)::int as objects, coalesce(sum(size_bytes), 0)::bigint as bytes
            from storage.blobs group by storage_pool`);
          const spaces = await tx.execute<{ pool: string; n: number }>(sql`
            select storage_pool as pool, count(*)::int as n from authz.spaces
            where storage_pool is not null group by storage_pool`);
          const defaultPool = inst?.pool ?? BUILTIN_POOL;
          return {
            defaultPool,
            pools: rows.map((p) => {
              const s = p.settings as Partial<S3PoolSettings> & { path?: string };
              const u = usage.find((r) => r.pool === p.id);
              return {
                id: p.id,
                name: p.name,
                provider: p.provider,
                builtin: p.provider === 'builtin',
                path: p.provider === 'builtin' ? builtinRoot() : (s.path ?? null),
                endpoint: s.endpoint ?? null,
                region: s.region ?? null,
                bucket: s.bucket ?? null,
                forcePathStyle: s.forcePathStyle ?? false,
                serverSideEncryption: s.serverSideEncryption ?? false,
                accessKeyHint: p.accessKeyHint,
                acceptingWrites: p.acceptingWrites,
                isDefault: p.id === defaultPool,
                usage: {
                  objects: u?.objects ?? 0,
                  bytes: Number(u?.bytes ?? 0),
                  spaces: spaces.find((r) => r.pool === p.id)?.n ?? 0,
                },
                lastCheck: p.lastCheckedAt
                  ? {
                      at: p.lastCheckedAt.toISOString(),
                      ok: p.lastCheckOk ?? false,
                      error: p.lastCheckError,
                    }
                  : null,
              };
            }),
          };
        }),
    );

    app.post(
      '/admin/storage/test',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Test connection settings without saving them',
          body: ConnectionSchema.extend({ poolId: z.string().optional() }),
          response: { 200: ProbeSchema },
        },
      },
      async (request) => {
        const existing = request.body.poolId ? await load(request.body.poolId) : undefined;
        if (existing?.provider === 'builtin')
          throw badRequest('The built-in pool is configured by the server');
        return (await probe(request.body, existing)).result;
      },
    );

    app.post(
      '/admin/storage/pools',
      {
        ...admin,
        schema: {
          tags,
          summary:
            'Add an S3-compatible pool or a folder on the server (only saved if the connection test passes)',
          body: ConnectionSchema.extend({
            id: z
              .string()
              .regex(/^[a-z0-9][a-z0-9-]{1,39}$/, 'Use 2–40 lowercase letters, digits and dashes'),
            name: z.string().trim().min(1).max(80),
          }),
        },
      },
      async (request, reply) => {
        const b = request.body;
        if (b.id === BUILTIN_POOL) throw conflict('“default” is reserved for the built-in pool');
        const exists = await withSystem(db, (tx) =>
          tx.select({ id: schema.pools.id }).from(schema.pools).where(eq(schema.pools.id, b.id)),
        );
        if (exists.length) throw conflict(`A pool called “${b.id}” already exists`);
        const local = b.provider === 'local';
        if (!local && (!b.accessKeyId || !b.secretAccessKey))
          throw badRequest('Access key and secret are required');
        const { result, settings } = await probe(b);
        if (!result.ok)
          return reply.code(422).type('application/problem+json').send(failed(result));
        await withSystem(db, async (tx) => {
          await tx.insert(schema.pools).values({
            id: b.id,
            name: b.name,
            provider: b.provider,
            settings,
            credentials: local
              ? null
              : sealSecret(
                  appSecret,
                  JSON.stringify({
                    accessKeyId: b.accessKeyId,
                    secretAccessKey: b.secretAccessKey,
                  }),
                ),
            accessKeyHint: local ? null : b.accessKeyId!.slice(-4),
            lastCheckedAt: new Date(),
            lastCheckOk: true,
          });
          await audit(tx, request, 'storage.pool.created', {
            pool: b.id,
            provider: b.provider,
            ...(local ? { path: settings.path } : { bucket: b.bucket }),
          });
        });
        return reply.code(201).send({ id: b.id, steps: result.steps });
      },
    );

    app.patch(
      '/admin/storage/pools/:id',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Change a pool (connection changes are tested before saving)',
          params: z.object({ id: z.string() }),
          body: ConnectionSchema.partial().extend({
            name: z.string().trim().min(1).max(80).optional(),
            acceptingWrites: z.boolean().optional(),
          }),
        },
      },
      async (request, reply) => {
        const row = await load(request.params.id);
        const b = request.body;
        const connectionKeys = [
          'provider',
          'path',
          'endpoint',
          'region',
          'bucket',
          'forcePathStyle',
          'serverSideEncryption',
          'accessKeyId',
          'secretAccessKey',
        ] as const;
        const touchesConnection = connectionKeys.some((k) => b[k] !== undefined);
        if (row.provider === 'builtin' && (touchesConnection || b.acceptingWrites !== undefined)) {
          throw badRequest(
            'The built-in pool is configured by the server’s environment; only its name can change here',
          );
        }
        if (b.acceptingWrites === false) {
          const [inst] = await withSystem(db, (tx) =>
            tx.select({ pool: schema.instance.defaultStoragePool }).from(schema.instance),
          );
          if ((inst?.pool ?? BUILTIN_POOL) === row.id)
            throw conflict('Choose another default pool before pausing this one');
        }

        const update: Partial<StoragePoolRow> = { updatedAt: new Date() };
        if (b.name !== undefined) update.name = b.name;
        if (b.acceptingWrites !== undefined) update.acceptingWrites = b.acceptingWrites;
        let steps: ProbeResult['steps'] | undefined;
        if (
          touchesConnection &&
          (row.provider === 'local') !== ((b.provider ?? row.provider) === 'local')
        )
          throw badRequest(
            'A pool can’t switch between a server folder and a bucket. Add a new pool instead.',
          );
        if (touchesConnection && row.provider === 'local') {
          const current = (row.settings as { path?: string }).path;
          const next = b.path ?? current!;
          if ((await realFolder(next)) !== current) {
            const [{ n } = { n: 0 }] = await withSystem(db, (tx) =>
              tx.execute<{ n: number }>(
                sql`select count(*)::int as n from storage.blobs where storage_pool = ${row.id}`,
              ),
            );
            if (n > 0)
              throw conflict(
                `This pool holds ${n} stored object(s), so its folder can’t change. Add a new pool and route spaces to it instead.`,
              );
          }
          const { result, settings } = await probe(
            { ...b, provider: 'local', path: next } as Connection,
            row,
          );
          if (!result.ok)
            return reply.code(422).type('application/problem+json').send(failed(result));
          steps = result.steps;
          update.settings = settings;
          update.lastCheckedAt = new Date();
          update.lastCheckOk = true;
          update.lastCheckError = null;
        } else if (touchesConnection) {
          const current = row.settings as unknown as S3PoolSettings;
          const merged: Connection = {
            provider: b.provider ?? (row.provider as Connection['provider']),
            endpoint: b.endpoint === undefined ? (current.endpoint ?? null) : b.endpoint,
            region: b.region ?? current.region,
            bucket: b.bucket ?? current.bucket,
            forcePathStyle: b.forcePathStyle ?? current.forcePathStyle,
            serverSideEncryption: b.serverSideEncryption ?? current.serverSideEncryption,
            ...(b.accessKeyId && { accessKeyId: b.accessKeyId }),
            ...(b.secretAccessKey && { secretAccessKey: b.secretAccessKey }),
          };
          // Pointing a pool that holds files at another bucket would orphan them all.
          const moved =
            merged.bucket !== current.bucket ||
            (merged.endpoint ?? null) !== (current.endpoint ?? null);
          if (moved) {
            const [{ n } = { n: 0 }] = await withSystem(db, (tx) =>
              tx.execute<{ n: number }>(
                sql`select count(*)::int as n from storage.blobs where storage_pool = ${row.id}`,
              ),
            );
            if (n > 0) {
              throw conflict(
                `This pool holds ${n} stored object(s). Its bucket and endpoint can’t change; add a new pool and route spaces to it instead.`,
              );
            }
          }
          const { result, settings } = await probe(merged, row);
          if (!result.ok)
            return reply.code(422).type('application/problem+json').send(failed(result));
          steps = result.steps;
          const creds = credentialsOf(row);
          const accessKeyId = merged.accessKeyId ?? creds.accessKeyId;
          update.provider = merged.provider;
          update.settings = settings;
          update.credentials = sealSecret(
            appSecret,
            JSON.stringify({
              accessKeyId,
              secretAccessKey: merged.secretAccessKey ?? creds.secretAccessKey,
            }),
          );
          update.accessKeyHint = accessKeyId.slice(-4);
          update.lastCheckedAt = new Date();
          update.lastCheckOk = true;
          update.lastCheckError = null;
        }
        await withSystem(db, async (tx) => {
          await tx.update(schema.pools).set(update).where(eq(schema.pools.id, row.id));
          await audit(tx, request, 'storage.pool.updated', {
            pool: row.id,
            changed: Object.keys(b).filter(
              (k) => k !== 'secretAccessKey' && b[k as keyof typeof b] !== undefined,
            ),
            ...(b.secretAccessKey && { secretRotated: true }),
          });
        });
        pools.invalidate(row.id);
        return { id: row.id, ...(steps && { steps }) };
      },
    );

    app.post(
      '/admin/storage/pools/:id/check',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Test a saved pool now',
          params: z.object({ id: z.string() }),
          response: { 200: ProbeSchema },
        },
      },
      async (request) => {
        const row = await load(request.params.id);
        const store = row.provider === 'builtin' ? pools.builtin : pools.build(row);
        let result: ProbeResult;
        try {
          result = await probeStore(store);
        } finally {
          if (store !== pools.builtin) (store as { destroy?: () => void }).destroy?.();
        }
        const failedStep = result.steps.find((s) => !s.ok);
        await withSystem(db, (tx) =>
          tx
            .update(schema.pools)
            .set({
              lastCheckedAt: new Date(),
              lastCheckOk: result.ok,
              lastCheckError: failedStep ? `${failedStep.step}: ${failedStep.error ?? ''}` : null,
            })
            .where(eq(schema.pools.id, row.id)),
        );
        return result;
      },
    );

    app.delete(
      '/admin/storage/pools/:id',
      {
        ...admin,
        schema: { tags, summary: 'Remove an empty pool', params: z.object({ id: z.string() }) },
      },
      async (request, reply) => {
        const row = await load(request.params.id);
        if (row.provider === 'builtin') throw badRequest('The built-in pool can’t be removed');
        await withSystem(db, async (tx) => {
          const [{ blobs, spaces, isDefault, sessions }] = (await tx.execute<{
            blobs: number;
            spaces: number;
            isDefault: boolean;
            sessions: number;
          }>(sql`select
              (select count(*)::int from storage.blobs where storage_pool = ${row.id}) as blobs,
              (select count(*)::int from authz.spaces where storage_pool = ${row.id}) as spaces,
              (select count(*)::int from files.upload_sessions where storage_pool = ${row.id}) as sessions,
              exists (select 1 from admin.instance where default_storage_pool = ${row.id}) as "isDefault"`)) as unknown as [
            { blobs: number; spaces: number; isDefault: boolean; sessions: number },
          ];
          if (isDefault) throw conflict('This is the default pool. Choose another default first.');
          if (spaces)
            throw conflict(
              `${spaces} space(s) still store new files here. Move them to another pool first.`,
            );
          if (blobs)
            throw conflict(
              `This pool still holds ${blobs} stored object(s), so it can’t be removed.`,
            );
          if (sessions)
            await tx
              .delete(schema.uploadSessions)
              .where(
                and(
                  eq(schema.uploadSessions.storagePool, row.id),
                  sql`status not in ('active','completing')`,
                ),
              );
          await tx.delete(schema.pools).where(eq(schema.pools.id, row.id));
          await audit(tx, request, 'storage.pool.deleted', { pool: row.id });
        });
        pools.invalidate(row.id);
        return reply.code(204).send();
      },
    );

    app.put(
      '/admin/storage/default',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Pool for new files when a space has none set',
          body: z.object({ poolId: z.string() }),
        },
      },
      async (request) => {
        await ensureInstance();
        const row = await load(request.body.poolId);
        if (!row.acceptingWrites) throw conflict('That pool is paused for new files');
        await withSystem(db, async (tx) => {
          const [inst] = await tx.select().from(schema.instance);
          if (!inst) throw conflict('Finish setup first');
          await tx.update(schema.instance).set({ defaultStoragePool: row.id });
          await audit(tx, request, 'storage.default.changed', {
            from: inst.defaultStoragePool,
            to: row.id,
          });
        });
        return { defaultPool: row.id };
      },
    );

    const SpaceRow = z.object({
      id: z.uuid(),
      name: z.string(),
      kind: z.enum(['personal', 'team']),
      owner: z.object({ name: z.string(), email: z.string() }).nullable(),
      storagePool: z.string().nullable(),
      usedBytes: z.number(),
    });

    app.get(
      '/admin/storage/spaces',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Spaces and where their new files go',
          querystring: z.object({ q: z.string().max(100).optional() }),
          response: { 200: z.array(SpaceRow) },
        },
      },
      (request) =>
        withSystem(db, async (tx) => {
          const q = request.query.q?.trim();
          const rows = await tx
            .select({
              id: schema.spaces.id,
              name: schema.spaces.name,
              kind: schema.spaces.kind,
              storagePool: schema.spaces.storagePool,
              ownerName: schema.users.displayName,
              ownerEmail: schema.users.email,
              usedBytes: sql<string>`(select coalesce(sum(b.size_bytes), 0) from storage.blobs b
                where b.key in (select v.blob_key from files.versions v join files.nodes n on n.id = v.node_id
                where n.space_id = ${schema.spaces.id}
                union select a.blob_key from media.assets a where a.space_id = ${schema.spaces.id}))`,
            })
            .from(schema.spaces)
            .leftJoin(schema.users, eq(schema.users.id, schema.spaces.ownerUserId))
            .where(
              q
                ? or(
                    ilike(schema.spaces.name, `%${q}%`),
                    ilike(schema.users.email, `%${q}%`),
                    ilike(schema.users.displayName, `%${q}%`),
                  )
                : undefined,
            )
            .orderBy(asc(schema.spaces.kind), asc(schema.spaces.name))
            .limit(200);
          return rows.map((r) => ({
            id: r.id,
            name: r.name,
            kind: r.kind,
            owner: r.ownerEmail ? { name: r.ownerName ?? r.ownerEmail, email: r.ownerEmail } : null,
            storagePool: r.storagePool,
            usedBytes: Number(r.usedBytes),
          }));
        }),
    );

    app.put(
      '/admin/storage/spaces/:id',
      {
        ...admin,
        schema: {
          tags,
          summary: 'Route a space’s new files to a pool (null = installation default)',
          params: z.object({ id: z.uuid() }),
          body: z.object({ poolId: z.string().nullable() }),
        },
      },
      async (request) => {
        const { poolId } = request.body;
        if (poolId) {
          const row = await load(poolId);
          if (!row.acceptingWrites) throw conflict('That pool is paused for new files');
        }
        await withSystem(db, async (tx) => {
          const [space] = await tx
            .update(schema.spaces)
            .set({ storagePool: poolId })
            .where(eq(schema.spaces.id, request.params.id))
            .returning({ id: schema.spaces.id });
          if (!space) throw notFound('No such space');
          await audit(tx, request, 'storage.space.routed', { pool: poolId }, space.id);
        });
        return { id: request.params.id, storagePool: poolId };
      },
    );
    done();
  };
}
