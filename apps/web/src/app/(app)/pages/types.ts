/** Pages (CLOUD-65): what the API returns. */

export interface PageDoc {
  type: 'doc';
  content?: JsonNode[];
}

export interface JsonNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: JsonNode[];
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  text?: string;
}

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

export interface Page extends PageSummary {
  spaceId: string;
  content: PageDoc;
  revision: number;
  updatedBy: { id: string; name: string } | null;
  createdAt: string;
  trashedAt: string | null;
  canEdit: boolean;
  canComment: boolean;
}

export interface PageVersion {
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
  subpages: number;
}

export interface PageHit {
  id: string;
  spaceId: string;
  title: string;
  icon: string | null;
  excerpt: string;
}

export const pageHref = (id: string) => `/pages?page=${id}`;

/** A page tree as nested lists: children by parent (null: the top). */
export function childrenOf(pages: PageSummary[]): Map<string | null, PageSummary[]> {
  const byParent = new Map<string | null, PageSummary[]>();
  const ids = new Set(pages.map((p) => p.id));
  for (const p of pages) {
    // A page whose parent isn't listed (trashed meanwhile) shows at the top.
    const parent = p.parentId && ids.has(p.parentId) ? p.parentId : null;
    const list = byParent.get(parent) ?? [];
    list.push(p);
    byParent.set(parent, list);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.position - b.position);
  return byParent;
}

/** The pages above this one, top first. */
export function ancestorsOf(pages: PageSummary[], id: string): PageSummary[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const out: PageSummary[] = [];
  let cur = byId.get(id)?.parentId ?? null;
  while (cur && byId.has(cur) && out.length < 50) {
    const p = byId.get(cur)!;
    out.unshift(p);
    cur = p.parentId;
  }
  return out;
}
