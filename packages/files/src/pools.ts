import { elevated, schema, withSystem, type Database, type Tx } from '@keepbox/db';
import {
  LocalBlobStore,
  openSecret,
  S3BlobStore,
  s3Options,
  type BlobStore,
  type S3PoolSettings,
} from '@keepbox/storage';
import { eq } from 'drizzle-orm';

export const BUILTIN_POOL = 'default';

export class PoolUnavailableError extends Error {
  override name = 'PoolUnavailableError';
  readonly statusCode = 503;
}

export type StoragePoolRow = typeof schema.pools.$inferSelect;

interface Cached {
  store: BlobStore;
  updatedAt: number;
  checkedAt: number;
}

/**
 * Resolves storage pools to blob stores (CLOUD-38).
 *
 * - `default` is the built-in store configured from the environment.
 * - Other pools are S3 buckets or server folders an admin added; S3 credentials are opened
 *   with APP_SECRET only when a store is built, and never leave this class.
 * - Stores are cached. Every `ttlMs` the pool's `updated_at` is re-read, so
 *   credential changes made by another process (API or worker) take effect
 *   within that window, and immediately in the process that made them.
 */
export class StoragePools {
  readonly #db: Database;
  readonly #builtin: BlobStore;
  readonly #appSecret: string | undefined;
  readonly #ttlMs: number;
  readonly #cache = new Map<string, Cached>();

  constructor(
    db: Database,
    builtin: BlobStore,
    options: { appSecret?: string; ttlMs?: number } = {},
  ) {
    this.#db = db;
    this.#builtin = builtin;
    this.#appSecret = options.appSecret;
    this.#ttlMs = options.ttlMs ?? 15_000;
  }

  get builtin(): BlobStore {
    return this.#builtin;
  }

  /** The blob store for a pool. Throws PoolUnavailableError for unknown pools. */
  async store(poolId: string): Promise<BlobStore> {
    if (poolId === BUILTIN_POOL) return this.#builtin;
    const now = Date.now();
    const cached = this.#cache.get(poolId);
    if (cached && now - cached.checkedAt < this.#ttlMs) return cached.store;

    const row = await this.#row(poolId);
    if (cached && row.updatedAt.getTime() === cached.updatedAt) {
      cached.checkedAt = now;
      return cached.store;
    }
    const store = this.build(row);
    this.#cache.set(poolId, { store, updatedAt: row.updatedAt.getTime(), checkedAt: now });
    (cached?.store as S3BlobStore | undefined)?.destroy?.();
    return store;
  }

  /** Builds a store from a pool row (also used to test a pool before saving changes). */
  build(row: Pick<StoragePoolRow, 'id' | 'provider' | 'settings' | 'credentials'>): BlobStore {
    if (row.provider === 'builtin') return this.#builtin;
    if (row.provider === 'local') {
      const path = (row.settings as { path?: string }).path;
      if (!path) throw new PoolUnavailableError(`Storage pool “${row.id}” has no folder`);
      return new LocalBlobStore(path);
    }
    if (!this.#appSecret)
      throw new PoolUnavailableError(
        `Storage pool “${row.id}” needs APP_SECRET to open its credentials`,
      );
    if (!row.credentials)
      throw new PoolUnavailableError(`Storage pool “${row.id}” has no credentials`);
    const credentials = JSON.parse(openSecret(this.#appSecret, row.credentials)) as {
      accessKeyId: string;
      secretAccessKey: string;
    };
    return new S3BlobStore(s3Options(row.settings as unknown as S3PoolSettings, credentials));
  }

  /** Drops a cached store right away (after an admin edit in this process). */
  invalidate(poolId: string) {
    const cached = this.#cache.get(poolId);
    this.#cache.delete(poolId);
    (cached?.store as S3BlobStore | undefined)?.destroy?.();
  }

  async #row(poolId: string): Promise<StoragePoolRow> {
    const [row] = await withSystem(this.#db, (tx) =>
      tx.select().from(schema.pools).where(eq(schema.pools.id, poolId)),
    );
    if (!row) throw new PoolUnavailableError(`Unknown storage pool “${poolId}”`);
    return row;
  }

  /**
   * The pool new files in a space go to: the space's own pool, else the
   * installation default, else the built-in pool. A pool that has stopped
   * accepting writes is skipped. Runs in the caller's transaction.
   */
  async writePool(tx: Tx, spaceId: string): Promise<string> {
    return elevated(tx, async () => {
      const [space] = await tx
        .select({ pool: schema.spaces.storagePool })
        .from(schema.spaces)
        .where(eq(schema.spaces.id, spaceId));
      const [instance] = await tx
        .select({ pool: schema.instance.defaultStoragePool })
        .from(schema.instance);
      const candidates = [space?.pool, instance?.pool].filter((p): p is string => !!p);
      for (const id of candidates) {
        const [pool] = await tx
          .select({ accepting: schema.pools.acceptingWrites })
          .from(schema.pools)
          .where(eq(schema.pools.id, id));
        if (pool?.accepting) return id;
      }
      return BUILTIN_POOL;
    });
  }

  /** Every pool id, for maintenance sweeps. */
  async ids(): Promise<string[]> {
    const rows = await withSystem(this.#db, (tx) =>
      tx.select({ id: schema.pools.id }).from(schema.pools),
    );
    const ids = rows.map((r) => r.id);
    return ids.includes(BUILTIN_POOL) ? ids : [BUILTIN_POOL, ...ids];
  }
}
