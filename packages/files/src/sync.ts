import { authorize, notFound, type ResourceRef } from '@keepbox/authz';
import { schema, withPrincipal, withSystem, type Database, type Tx } from '@keepbox/db';
import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { ListedNode } from './service.ts';

/** A node as sync clients see it: its listing plus the content's SHA-256 (null for folders). */
export type SyncNode = ListedNode & { sha256: string | null };

export type SyncChange = { node: SyncNode } | { id: string; deleted: true };

export interface SyncScope {
  spaceId: string;
  /** A folder inside the space: only what's under it (not the folder itself). */
  rootId?: string | null | undefined;
}

/** The cursor is older than the journal's 30 days (ADR-0042): list the tree again. Maps to 410. */
export class SyncCursorExpiredError extends Error {
  override name = 'SyncCursorExpiredError';
  readonly statusCode = 410;
  constructor() {
    super('This sync cursor has expired; list the tree again');
  }
}

const MAX_I64 = 9223372036854775807n;

/** "<xid>.<seq>": a position in the journal. */
interface Position {
  xid: bigint;
  seq: bigint;
}

export function encodeCursor(p: Position): string {
  return `${p.xid}.${p.seq}`;
}

export function decodeCursor(cursor: string): Position | null {
  const m = /^(\d{1,20})\.(\d{1,20})$/.exec(cursor);
  if (!m) return null;
  const xid = BigInt(m[1]!);
  const seq = BigInt(m[2]!);
  return xid <= MAX_I64 && seq <= MAX_I64 ? { xid, seq } : null;
}

/** Oldest transaction still running: everything older is final, so the feed never reads past it. */
async function safeXmin(tx: Tx): Promise<bigint> {
  const [row] = await tx.execute<{ xmin: string }>(
    sql`select pg_snapshot_xmin(pg_current_snapshot())::text as xmin`,
  );
  return BigInt(row!.xmin);
}

/**
 * The sync feed (ADR-0042): a paged listing of a space (or folder) and the
 * changes since a cursor, read from `files.changes`. Both authorize `view` on
 * the scope and load nodes under row-level security, so they show exactly
 * what the caller can see; anything they can no longer see reads as deleted.
 */
export class SyncFeed {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async #authorize(tx: Tx, scope: SyncScope) {
    const ref: ResourceRef = scope.rootId
      ? { type: 'files.node', id: scope.rootId }
      : { type: 'authz.space', id: scope.spaceId };
    await authorize(tx, 'view', ref);
    if (scope.rootId) {
      const [root] = await tx
        .select({ spaceId: schema.nodes.spaceId, kind: schema.nodes.kind })
        .from(schema.nodes)
        .where(eq(schema.nodes.id, scope.rootId));
      if (!root || root.spaceId !== scope.spaceId || root.kind !== 'folder') throw notFound();
    }
  }

  #inScope(scope: SyncScope) {
    return and(
      eq(schema.nodes.spaceId, scope.spaceId),
      scope.rootId ? sql`${scope.rootId}::uuid = any(${schema.nodes.path})` : undefined,
    );
  }

  async #load(tx: Tx, where: ReturnType<typeof and>, limit?: number): Promise<SyncNode[]> {
    const query = tx
      .select({
        node: schema.nodes,
        size: schema.versions.sizeBytes,
        mimeType: schema.versions.mimeType,
        fileModifiedAt: schema.versions.fileModifiedAt,
        sha256: schema.versions.sha256,
      })
      .from(schema.nodes)
      .leftJoin(schema.versions, eq(schema.versions.id, schema.nodes.currentVersionId))
      .where(where)
      .orderBy(asc(schema.nodes.id));
    const rows = limit ? await query.limit(limit) : await query;
    return rows.map((r) => ({
      ...r.node,
      size: r.size,
      mimeType: r.mimeType,
      modifiedAt: r.fileModifiedAt ?? r.node.updatedAt,
      sha256: r.sha256,
    }));
  }

  /**
   * One page of everything in scope (not trashed), by ID. Start from the first
   * page's `cursor` afterwards: changes during the paging come through the feed.
   */
  async tree(
    userId: string,
    scope: SyncScope,
    options: { after?: string | undefined; limit?: number } = {},
  ): Promise<{ items: SyncNode[]; next: string | null; cursor: string }> {
    const limit = Math.min(Math.max(options.limit ?? 1000, 1), 5000);
    return withPrincipal(this.#db, userId, async (tx) => {
      await this.#authorize(tx, scope);
      const xmin = await safeXmin(tx);
      const items = await this.#load(
        tx,
        and(
          this.#inScope(scope),
          isNull(schema.nodes.trashedAt),
          options.after ? gt(schema.nodes.id, options.after) : undefined,
        ),
        limit,
      );
      return {
        items,
        next: items.length === limit ? items[items.length - 1]!.id : null,
        // Every transaction older than this snapshot's oldest running one is in the listing.
        cursor: encodeCursor({ xid: xmin - 1n, seq: MAX_I64 }),
      };
    });
  }

  /**
   * What changed in scope after `cursor`: each node's current state, or
   * deleted (gone, trashed, moved out, or no longer visible). `more` means
   * ask again at once with the new cursor.
   */
  async changes(
    userId: string,
    scope: SyncScope,
    cursor: string,
    options: { limit?: number } = {},
  ): Promise<{ items: SyncChange[]; cursor: string; more: boolean }> {
    const from = decodeCursor(cursor);
    if (!from) throw new SyncCursorExpiredError();
    const limit = Math.min(Math.max(options.limit ?? 1000, 1), 5000);
    return withPrincipal(this.#db, userId, async (tx) => {
      await this.#authorize(tx, scope);
      const xmin = await safeXmin(tx);
      const journal = await withSystem(this.#db, async (sys) => {
        const [horizon] = await sys.select().from(schema.changesHorizon);
        if (horizon && from.xid <= horizon.xid && horizon.xid > 0n) return null;
        return sys
          .select({
            xid: schema.changes.xid,
            seq: schema.changes.seq,
            nodeId: schema.changes.nodeId,
          })
          .from(schema.changes)
          .where(
            and(
              eq(schema.changes.spaceId, scope.spaceId),
              sql`(${schema.changes.xid}, ${schema.changes.seq}) > (${from.xid}, ${from.seq})`,
              sql`${schema.changes.xid} < ${xmin}`,
              scope.rootId ? sql`${scope.rootId}::uuid = any(${schema.changes.path})` : undefined,
            ),
          )
          .orderBy(asc(schema.changes.xid), asc(schema.changes.seq))
          .limit(limit);
      });
      if (!journal) throw new SyncCursorExpiredError();

      const ids = [...new Set(journal.map((r) => r.nodeId))];
      const live = ids.length
        ? await this.#load(
            tx,
            and(
              this.#inScope(scope),
              isNull(schema.nodes.trashedAt),
              inArray(schema.nodes.id, ids),
            ),
          )
        : [];
      const byId = new Map(live.map((n) => [n.id, n]));
      const items: SyncChange[] = ids.map((id) => {
        const node = byId.get(id);
        return node ? { node } : { id, deleted: true as const };
      });
      const last = journal[journal.length - 1];
      return {
        items,
        cursor: last ? encodeCursor(last) : cursor,
        more: journal.length === limit,
      };
    });
  }

  /** Maintenance: forget journal rows older than `days`; older cursors then resync. */
  async prune(days = 30): Promise<number> {
    return withSystem(this.#db, async (tx) => {
      const deleted = await tx
        .delete(schema.changes)
        .where(sql`${schema.changes.at} < now() - make_interval(days => ${days})`)
        .returning({ xid: schema.changes.xid });
      if (!deleted.length) return 0;
      const top = deleted.reduce((m, r) => (r.xid > m ? r.xid : m), 0n);
      await tx
        .update(schema.changesHorizon)
        .set({ xid: sql`greatest(${schema.changesHorizon.xid}, ${top})` })
        .where(eq(schema.changesHorizon.id, 1));
      return deleted.length;
    });
  }
}
