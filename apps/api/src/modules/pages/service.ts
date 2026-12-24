import { authorize, effectiveRole, invalid, notFound, roleAllows } from '@keepbox/authz';
import {
  EMPTY_PAGE,
  schema,
  withPrincipal,
  type Database,
  type PageDoc,
  type Role,
  type Tx,
} from '@keepbox/db';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { conflict } from '../../http-error.ts';

/** A page as listed in its space's tree. */
export interface PageSummary {
  id: string;
  parentId: string | null;
  position: number;
  title: string;
  icon: string | null;
  isHome: boolean;
  updatedAt: string;
}

export interface PageTree {
  pages: PageSummary[];
  canEdit: boolean;
}

export interface PageDto extends PageSummary {
  spaceId: string;
  content: PageDoc;
  revision: number;
  updatedBy: { id: string; name: string } | null;
  createdAt: string;
  trashedAt: string | null;
  canEdit: boolean;
  canComment: boolean;
}

export interface PageVersionSummary {
  id: string;
  revision: number;
  title: string;
  author: { id: string; name: string } | null;
  createdAt: string;
  updatedAt: string;
}

export interface TrashedPage {
  id: string;
  title: string;
  icon: string | null;
  trashedAt: string;
  /** How many subpages went with it. */
  subpages: number;
}

export interface PageHit {
  id: string;
  spaceId: string;
  title: string;
  icon: string | null;
  /** A little of the text around the match. */
  excerpt: string;
}

/** Larger pages are refused (they belong in a file). */
export const MAX_PAGE_BYTES = 2_000_000;
export const MAX_TITLE_LENGTH = 300;
/** One person's saves within this window are one version. */
const VERSION_WINDOW_MINUTES = 10;

const SAFE_URL = /^(https?:|mailto:|tel:|\/(?!\/)|#)/i;

type Json = Record<string, unknown>;

/**
 * Checks a page's body and gets its words. The editor's own schema decides
 * what renders; here, links and images must point somewhere safe
 * (no `javascript:` and the like), and anything else is dropped.
 */
export function cleanDoc(doc: unknown): { doc: PageDoc; text: string } {
  if (!doc || typeof doc !== 'object' || (doc as Json).type !== 'doc') {
    throw invalid('A page’s content must be a document');
  }
  const words: string[] = [];
  const visit = (node: unknown, depth: number): Json | null => {
    if (depth > 64) throw invalid('That page is nested too deeply');
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    const n = node as Json;
    if (typeof n.type !== 'string') return null;
    const out: Json = { ...n };
    if (n.type === 'text') {
      if (typeof n.text !== 'string') return null;
      words.push(n.text);
    }
    if (n.attrs && typeof n.attrs === 'object') {
      const attrs = { ...(n.attrs as Json) };
      for (const key of ['src', 'href']) {
        const v = attrs[key];
        if (v != null && (typeof v !== 'string' || !SAFE_URL.test(v.trim()))) attrs[key] = null;
      }
      out.attrs = attrs;
    }
    if (Array.isArray(n.marks)) {
      out.marks = n.marks
        .map((m) => visit(m, depth + 1))
        .filter((m): m is Json => !!m && !(m.type === 'link' && !(m.attrs as Json)?.href));
    }
    if (Array.isArray(n.content)) {
      out.content = n.content.map((c) => visit(c, depth + 1)).filter((c): c is Json => !!c);
      // Blocks read as separate words.
      if (n.type !== 'text' && n.type !== 'paragraph' && n.type !== 'heading') words.push('\n');
    }
    if (n.type === 'paragraph' || n.type === 'heading') words.push('\n');
    return out;
  };
  const cleaned = visit(doc, 0) as unknown as PageDoc;
  if (Buffer.byteLength(JSON.stringify(cleaned)) > MAX_PAGE_BYTES) {
    throw invalid('That page is too large; put big content in a file and link to it');
  }
  const text = words
    .join(' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
  return { doc: cleaned, text };
}

const cleanTitle = (title: string) => {
  const t = title.replace(/\s+/g, ' ').trim();
  if (!t) throw invalid('A page needs a title');
  if (t.length > MAX_TITLE_LENGTH) throw invalid('That title is too long');
  return t;
};

const cleanIcon = (icon: string | null | undefined) => {
  if (icon == null) return null;
  const i = icon.trim();
  if (!i) return null;
  if ([...i].length > 4) throw invalid('An icon is a single emoji');
  return i;
};

const iso = (d: Date) => d.toISOString();
const spaceRef = (id: string) => ({ type: 'authz.space' as const, id });
const pageRef = (id: string) => ({ type: 'pages.page' as const, id });

type PageRow = typeof schema.pages.$inferSelect;

const summary = (p: PageRow): PageSummary => ({
  id: p.id,
  parentId: p.parentId,
  position: p.position,
  title: p.title,
  icon: p.icon,
  isHome: p.isHome === 1,
  updatedAt: iso(p.updatedAt),
});

/**
 * Pages: a wiki for each space (CLOUD-65, ADR-0045). Access follows the
 * space's roles, enforced by row-level security (migration 0050); the
 * service checks first so callers get clear errors.
 */
export class PagesService {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  /** A space's pages (not in the trash), for its tree. */
  async tree(userId: string, spaceId: string): Promise<PageTree> {
    return withPrincipal(this.#db, userId, async (tx) => {
      const role = await authorize(tx, 'view', spaceRef(spaceId));
      const rows = await tx
        .select()
        .from(schema.pages)
        .where(and(eq(schema.pages.spaceId, spaceId), isNull(schema.pages.trashedAt)))
        .orderBy(asc(schema.pages.position), asc(schema.pages.createdAt));
      return { pages: rows.map(summary), canEdit: roleAllows(role, 'edit') };
    });
  }

  async get(userId: string, id: string): Promise<PageDto> {
    return withPrincipal(this.#db, userId, async (tx) => {
      const role = await authorize(tx, 'view', pageRef(id));
      return this.#dto(tx, await this.#row(tx, id), role);
    });
  }

  /** The page a space opens on, if it has one. */
  async home(userId: string, spaceId: string): Promise<string | null> {
    return withPrincipal(this.#db, userId, async (tx) => {
      await authorize(tx, 'view', spaceRef(spaceId));
      const [row] = await tx
        .select({ id: schema.pages.id })
        .from(schema.pages)
        .where(
          and(
            eq(schema.pages.spaceId, spaceId),
            eq(schema.pages.isHome, 1),
            isNull(schema.pages.trashedAt),
          ),
        );
      return row?.id ?? null;
    });
  }

  async create(
    userId: string,
    input: {
      spaceId: string;
      parentId?: string | null | undefined;
      title?: string | undefined;
      icon?: string | null | undefined;
      content?: unknown;
      home?: boolean | undefined;
    },
  ): Promise<PageDto> {
    return withPrincipal(this.#db, userId, async (tx) => {
      const role = await authorize(tx, 'edit', spaceRef(input.spaceId));
      const parentId = input.parentId ?? null;
      if (parentId) {
        const parent = await this.#row(tx, parentId);
        if (parent.spaceId !== input.spaceId || parent.trashedAt) {
          throw invalid('That parent page isn’t in this space');
        }
      }
      const { doc, text } = cleanDoc(input.content ?? EMPTY_PAGE);
      const [last] = await tx
        .select({ max: sql<number | null>`max(${schema.pages.position})` })
        .from(schema.pages)
        .where(
          and(
            eq(schema.pages.spaceId, input.spaceId),
            parentId ? eq(schema.pages.parentId, parentId) : isNull(schema.pages.parentId),
          ),
        );
      if (input.home) await this.#clearHome(tx, input.spaceId);
      const [row] = await tx
        .insert(schema.pages)
        .values({
          spaceId: input.spaceId,
          parentId,
          position: (last?.max ?? -1) + 1,
          title: cleanTitle(input.title ?? 'Untitled'),
          icon: cleanIcon(input.icon),
          content: doc,
          contentText: text,
          isHome: input.home ? 1 : 0,
          createdBy: userId,
          updatedBy: userId,
        })
        .returning();
      return this.#dto(tx, row!, role);
    });
  }

  /**
   * Saves a page. Content saves name the revision they were made from; when
   * someone else saved in between, the save is refused (409) so nothing is
   * overwritten unseen.
   */
  async update(
    userId: string,
    id: string,
    input: {
      baseRevision?: number | undefined;
      title?: string | undefined;
      icon?: string | null | undefined;
      content?: unknown;
    },
  ): Promise<PageDto> {
    return withPrincipal(this.#db, userId, async (tx) => {
      const role = await authorize(tx, 'edit', pageRef(id));
      const [page] = await tx
        .select()
        .from(schema.pages)
        .where(eq(schema.pages.id, id))
        .for('update');
      if (!page) throw notFound();
      if (page.trashedAt) throw invalid('Restore this page from the trash to change it');
      if (input.content !== undefined) {
        if (input.baseRevision === undefined) throw invalid('Say which revision this edit is from');
        if (input.baseRevision !== page.revision) {
          throw conflict('Someone else changed this page; reload it to see their changes');
        }
      }
      const set: Partial<typeof schema.pages.$inferInsert> = {};
      if (input.title !== undefined) set.title = cleanTitle(input.title);
      if (input.icon !== undefined) set.icon = cleanIcon(input.icon);
      if (input.content !== undefined) {
        const { doc, text } = cleanDoc(input.content);
        set.content = doc;
        set.contentText = text;
      }
      if (Object.keys(set).length === 0) return this.#dto(tx, page, role);
      const [row] = await tx
        .update(schema.pages)
        .set({
          ...set,
          // Only content saves move the revision: renaming never conflicts with someone typing.
          ...(input.content !== undefined && { revision: sql`${schema.pages.revision} + 1` }),
          updatedBy: userId,
          updatedAt: sql`now()`,
        })
        .where(eq(schema.pages.id, id))
        .returning();
      await this.#snapshot(tx, row!, userId);
      return this.#dto(tx, row!, role);
    });
  }

  /** Moves a page under another (or to the top) at a position among its new siblings. */
  async move(
    userId: string,
    id: string,
    input: { parentId: string | null; index: number },
  ): Promise<PageTree> {
    const spaceId = await withPrincipal(this.#db, userId, async (tx) => {
      await authorize(tx, 'edit', pageRef(id));
      const page = await this.#row(tx, id);
      if (page.trashedAt) throw invalid('Restore this page from the trash to move it');
      if (input.parentId) {
        const parent = await this.#row(tx, input.parentId);
        if (parent.spaceId !== page.spaceId || parent.trashedAt) {
          throw invalid('Pages can only move within their space');
        }
        // Not under itself.
        const [loop] = await tx.execute<{ found: boolean }>(sql`
          with recursive up as (
            select id, parent_id from pages.pages where id = ${input.parentId}::uuid
            union all select p.id, p.parent_id from pages.pages p join up on p.id = up.parent_id
          ) select exists (select 1 from up where id = ${id}::uuid) as found`);
        if (loop?.found) throw invalid('A page can’t go inside itself');
      }
      const siblings = (
        await tx
          .select({ id: schema.pages.id })
          .from(schema.pages)
          .where(
            and(
              eq(schema.pages.spaceId, page.spaceId),
              input.parentId
                ? eq(schema.pages.parentId, input.parentId)
                : isNull(schema.pages.parentId),
              isNull(schema.pages.trashedAt),
            ),
          )
          .orderBy(asc(schema.pages.position), asc(schema.pages.createdAt))
      )
        .map((s) => s.id)
        .filter((s) => s !== id);
      const at = Math.max(0, Math.min(input.index, siblings.length));
      siblings.splice(at, 0, id);
      for (const [position, sid] of siblings.entries()) {
        await tx
          .update(schema.pages)
          .set(sid === id ? { parentId: input.parentId, position } : { position })
          .where(eq(schema.pages.id, sid));
      }
      return page.spaceId;
    });
    return this.tree(userId, spaceId);
  }

  /** Makes a page the one its space opens on (or none, with `home: false`). */
  async setHome(userId: string, id: string, home: boolean): Promise<PageDto> {
    return withPrincipal(this.#db, userId, async (tx) => {
      const role = await authorize(tx, 'edit', pageRef(id));
      const page = await this.#row(tx, id);
      if (page.trashedAt) throw invalid('Restore this page from the trash first');
      await this.#clearHome(tx, page.spaceId);
      if (home) {
        await tx.update(schema.pages).set({ isHome: 1 }).where(eq(schema.pages.id, id));
      }
      return this.#dto(tx, await this.#row(tx, id), role);
    });
  }

  /** Into the trash, with its subpages. */
  async trash(userId: string, id: string): Promise<void> {
    await withPrincipal(this.#db, userId, async (tx) => {
      await authorize(tx, 'trash', pageRef(id));
      const page = await this.#row(tx, id);
      if (page.trashedAt) return;
      await tx.execute(sql`
        with recursive down as (
          select id from pages.pages where id = ${id}::uuid
          union all select p.id from pages.pages p join down on p.parent_id = down.id
            where p.trashed_at is null
        )
        update pages.pages set trashed_at = now(), trashed_by = ${userId}::uuid,
          trash_root_id = ${id}::uuid, is_home = 0
        where id in (select id from down)`);
    });
  }

  /** Back from the trash, with what went with it. If its parent is gone, it goes to the top. */
  async restore(userId: string, id: string): Promise<PageDto> {
    return withPrincipal(this.#db, userId, async (tx) => {
      const role = await authorize(tx, 'restore', pageRef(id));
      const page = await this.#row(tx, id);
      if (!page.trashedAt || page.trashRootId !== id) {
        throw invalid('Restore the page that was put in the trash');
      }
      let parentId = page.parentId;
      if (parentId) {
        const [parent] = await tx
          .select({ trashedAt: schema.pages.trashedAt })
          .from(schema.pages)
          .where(eq(schema.pages.id, parentId));
        if (!parent || parent.trashedAt) parentId = null;
      }
      await tx
        .update(schema.pages)
        .set({ trashedAt: null, trashedBy: null, trashRootId: null })
        .where(and(eq(schema.pages.trashRootId, id), sql`${schema.pages.id} <> ${id}::uuid`));
      const [row] = await tx
        .update(schema.pages)
        .set({ trashedAt: null, trashedBy: null, trashRootId: null, parentId })
        .where(eq(schema.pages.id, id))
        .returning();
      return this.#dto(tx, row!, role);
    });
  }

  /** Gone for good (only from the trash). */
  async deleteForever(userId: string, id: string): Promise<void> {
    await withPrincipal(this.#db, userId, async (tx) => {
      await authorize(tx, 'trash', pageRef(id));
      const page = await this.#row(tx, id);
      if (!page.trashedAt || page.trashRootId !== id) {
        throw invalid('Only pages in the trash can be deleted for good');
      }
      await tx.delete(schema.pages).where(eq(schema.pages.id, id));
    });
  }

  async trashed(userId: string, spaceId: string): Promise<TrashedPage[]> {
    return withPrincipal(this.#db, userId, async (tx) => {
      await authorize(tx, 'view', spaceRef(spaceId));
      const rows = await tx.execute<{
        id: string;
        title: string;
        icon: string | null;
        trashed_at: Date;
        subpages: number;
      }>(sql`
        select p.id, p.title, p.icon, p.trashed_at,
          (select count(*)::int from pages.pages c where c.trash_root_id = p.id and c.id <> p.id) as subpages
        from pages.pages p
        where p.space_id = ${spaceId}::uuid and p.trash_root_id = p.id
        order by p.trashed_at desc`);
      return rows.map((r) => ({
        id: r.id,
        title: r.title,
        icon: r.icon,
        trashedAt: iso(new Date(r.trashed_at)),
        subpages: r.subpages,
      }));
    });
  }

  async versions(userId: string, id: string): Promise<PageVersionSummary[]> {
    return withPrincipal(this.#db, userId, async (tx) => {
      await authorize(tx, 'view', pageRef(id));
      const rows = await tx
        .select({ v: schema.pageVersions, name: schema.users.displayName })
        .from(schema.pageVersions)
        .leftJoin(schema.users, eq(schema.users.id, schema.pageVersions.createdBy))
        .where(eq(schema.pageVersions.pageId, id))
        .orderBy(desc(schema.pageVersions.updatedAt))
        .limit(200);
      return rows.map(({ v, name }) => ({
        id: v.id,
        revision: v.revision,
        title: v.title,
        author: v.createdBy ? { id: v.createdBy, name: name ?? 'Someone' } : null,
        createdAt: iso(v.createdAt),
        updatedAt: iso(v.updatedAt),
      }));
    });
  }

  async version(
    userId: string,
    id: string,
    versionId: string,
  ): Promise<{ title: string; content: PageDoc }> {
    return withPrincipal(this.#db, userId, async (tx) => {
      await authorize(tx, 'view', pageRef(id));
      const [v] = await tx
        .select({ title: schema.pageVersions.title, content: schema.pageVersions.content })
        .from(schema.pageVersions)
        .where(and(eq(schema.pageVersions.id, versionId), eq(schema.pageVersions.pageId, id)));
      if (!v) throw notFound();
      return v;
    });
  }

  /** Makes an earlier version current again (as a new save; nothing is lost). */
  async restoreVersion(userId: string, id: string, versionId: string): Promise<PageDto> {
    const v = await this.version(userId, id, versionId);
    const page = await this.get(userId, id);
    return this.update(userId, id, {
      baseRevision: page.revision,
      title: v.title,
      content: v.content,
    });
  }

  /** Pages whose title or words match, in the spaces you can see (or one of them). */
  async search(
    userId: string,
    query: string,
    opts: { spaceId?: string; limit?: number } = {},
  ): Promise<PageHit[]> {
    const q = query.trim();
    if (!q) return [];
    return withPrincipal(this.#db, userId, async (tx) => {
      if (opts.spaceId) await authorize(tx, 'view', spaceRef(opts.spaceId));
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const rows = await tx.execute<{
        id: string;
        space_id: string;
        title: string;
        icon: string | null;
        excerpt: string;
      }>(sql`
        select p.id, p.space_id, p.title, p.icon,
          coalesce(substring(p.content_text from greatest(1, position(lower(${q}) in lower(p.content_text)) - 60) for 180), '') as excerpt
        from pages.pages p
        where p.trashed_at is null
          ${opts.spaceId ? sql`and p.space_id = ${opts.spaceId}::uuid` : sql``}
          and (to_tsvector('simple', p.title || ' ' || p.content_text) @@ websearch_to_tsquery('simple', ${q})
               or p.title ilike ${like})
        order by (p.title ilike ${like}) desc,
          ts_rank(to_tsvector('simple', p.title || ' ' || p.content_text), websearch_to_tsquery('simple', ${q})) desc,
          p.updated_at desc
        limit ${opts.limit ?? 30}`);
      return rows.map((r) => ({
        id: r.id,
        spaceId: r.space_id,
        title: r.title,
        icon: r.icon,
        excerpt: r.excerpt.replace(/\s+/g, ' ').trim(),
      }));
    });
  }

  // ------------------------------------------------------------------ helpers

  async #row(tx: Tx, id: string): Promise<PageRow> {
    const [row] = await tx.select().from(schema.pages).where(eq(schema.pages.id, id));
    if (!row) throw notFound();
    return row;
  }

  async #dto(tx: Tx, p: PageRow, role: Role | null): Promise<PageDto> {
    role ??= await effectiveRole(tx, pageRef(p.id));
    let updatedBy: PageDto['updatedBy'] = null;
    if (p.updatedBy) {
      const [u] = await tx
        .select({ name: schema.users.displayName })
        .from(schema.users)
        .where(eq(schema.users.id, p.updatedBy));
      updatedBy = { id: p.updatedBy, name: u?.name ?? 'Someone' };
    }
    return {
      ...summary(p),
      spaceId: p.spaceId,
      content: p.content,
      revision: p.revision,
      updatedBy,
      createdAt: iso(p.createdAt),
      trashedAt: p.trashedAt ? iso(p.trashedAt) : null,
      canEdit: !p.trashedAt && roleAllows(role, 'edit'),
      canComment: roleAllows(role, 'comment'),
    };
  }

  async #clearHome(tx: Tx, spaceId: string) {
    await tx
      .update(schema.pages)
      .set({ isHome: 0 })
      .where(and(eq(schema.pages.spaceId, spaceId), eq(schema.pages.isHome, 1)));
  }

  /** Records the page as it now is: one person's saves within minutes are one version. */
  async #snapshot(tx: Tx, p: PageRow, userId: string) {
    const [latest] = await tx
      .select()
      .from(schema.pageVersions)
      .where(eq(schema.pageVersions.pageId, p.id))
      .orderBy(desc(schema.pageVersions.updatedAt))
      .limit(1);
    const recent =
      latest &&
      latest.createdBy === userId &&
      Date.now() - latest.updatedAt.getTime() < VERSION_WINDOW_MINUTES * 60_000;
    if (recent) {
      await tx
        .update(schema.pageVersions)
        .set({ revision: p.revision, title: p.title, content: p.content, updatedAt: sql`now()` })
        .where(eq(schema.pageVersions.id, latest.id));
    } else {
      await tx.insert(schema.pageVersions).values({
        pageId: p.id,
        revision: p.revision,
        title: p.title,
        content: p.content,
        createdBy: userId,
      });
    }
  }
}
