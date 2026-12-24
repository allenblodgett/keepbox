'use client';

import { EditorContent, useEditor } from '@tiptap/react';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  FolderClosed,
  History,
  Home,
  Link2,
  MessageSquare,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Search,
  SmilePlus,
  Trash2,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { CommentsThread, relativeTime } from '../../../components/comments';
import { PresenceAvatars } from '../../../components/presence';
import { Dialog, DropdownMenuButton, useToast, type MenuEntry } from '../../../components/ui';
import { api, ApiError } from '../../../lib/api';
import { idParam } from '../../../lib/ids';
import { useLive } from '../../../lib/realtime';
import type { Space } from '../files/types';
import { PageEditor, pageExtensions, type PageEditorHandle, type SaveState } from './editor';
import { fileNameFor, saveText, toHtmlDocument, toMarkdown } from './export';
import {
  ancestorsOf,
  childrenOf,
  pageHref,
  type Page,
  type PageHit,
  type PageSummary,
  type PageTree,
  type PageVersion,
  type TrashedPage,
} from './types';

const ICONS = [
  '📄',
  '🏠',
  '📌',
  '📣',
  '📅',
  '✅',
  '💡',
  '📚',
  '🎵',
  '🎤',
  '🚚',
  '🧭',
  '🛠️',
  '📷',
  '⭐',
  '❤️',
];

/**
 * Pages (CLOUD-65): a space's wiki. The tree of pages on the left, the page
 * on the right, comments beside it when open.
 *
 *   /pages?space=<id>              the space's home page (or its first page)
 *   /pages?page=<id>               one page
 *   /pages?space=<id>&view=trash   pages in the trash
 */
export function PagesView() {
  const params = useSearchParams();
  const router = useRouter();
  const toast = useToast();
  const pageId = idParam(params.get('page'));
  const view = params.get('view');
  const showComments = params.get('comments') === '1';

  const [spaces, setSpaces] = useState<Space[]>([]);
  const [page, setPage] = useState<Page | null>(null);
  const [missing, setMissing] = useState(false);
  const [tree, setTree] = useState<PageTree | null>(null);
  const spaceId = page?.spaceId ?? idParam(params.get('space'));
  const space = spaces.find((s) => s.id === spaceId) ?? null;

  useEffect(() => {
    api<Space[]>('/spaces').then(setSpaces, () => {});
  }, []);

  // The page.
  const loadPage = useCallback(async () => {
    if (!pageId) {
      setPage(null);
      return;
    }
    try {
      setPage(await api<Page>(`/pages/${pageId}`));
      setMissing(false);
    } catch {
      setMissing(true);
    }
  }, [pageId]);
  useEffect(() => {
    setPage(null);
    setMissing(false);
    void loadPage();
  }, [loadPage]);
  useLive(pageId ? [`page:${pageId}`] : null, () => void loadPage(), 500);

  // The space's tree.
  const loadTree = useCallback(async () => {
    if (!spaceId) return;
    try {
      setTree(await api<PageTree>(`/pages?spaceId=${spaceId}`));
    } catch {
      setTree({ pages: [], canEdit: false });
    }
  }, [spaceId]);
  useEffect(() => {
    setTree(null);
    void loadTree();
  }, [loadTree]);
  useLive(spaceId ? [`pages:${spaceId}`] : null, () => void loadTree(), 500);

  // A space with no page chosen opens on its home page (or its first page).
  useEffect(() => {
    if (pageId || view || !tree || !spaceId) return;
    const start = tree.pages.find((p) => p.isHome) ?? childrenOf(tree.pages).get(null)?.[0];
    if (start) router.replace(pageHref(start.id));
  }, [pageId, view, tree, spaceId, router]);

  const go = (href: string) => router.push(href);

  const create = async (parentId: string | null, opts: { home?: boolean; title?: string } = {}) => {
    if (!spaceId) return;
    try {
      const made = await api<Page>('/pages', {
        body: { spaceId, parentId, title: opts.title ?? 'Untitled', home: opts.home ?? false },
      });
      await loadTree();
      if (opts.home) router.refresh();
      go(pageHref(made.id));
    } catch (err) {
      toast.show((err as Error).message, { tone: 'error' });
    }
  };

  if (!spaceId) {
    return (
      <div className="empty-state">
        {missing
          ? 'That page isn’t available. It may be in the trash, or not shared with you.'
          : 'Loading…'}
      </div>
    );
  }

  return (
    <div className={`pages-layout${showComments && page ? ' with-side' : ''}`}>
      <PageTreePanel
        spaceId={spaceId}
        space={space}
        tree={tree}
        currentId={pageId}
        onCreate={(parentId) => void create(parentId)}
        onMoved={setTree}
        trashOpen={view === 'trash'}
      />
      <main className="pages-main">
        {view === 'trash' ? (
          <PagesTrash
            spaceId={spaceId}
            canEdit={tree?.canEdit ?? false}
            onChanged={() => void loadTree()}
          />
        ) : page ? (
          <PageScreen
            key={page.id}
            page={page}
            space={space}
            tree={tree?.pages ?? []}
            onChange={setPage}
            onCreateSubpage={() => void create(page.id)}
            showComments={showComments}
          />
        ) : missing ? (
          <div className="empty-state">
            That page isn’t available. It may be in the trash, or not shared with you.
          </div>
        ) : tree && !pageId && tree.pages.length === 0 ? (
          <div className="pages-empty">
            <BookOpen size={40} strokeWidth={1.4} />
            <h2>No pages in {space?.name ?? 'this space'} yet</h2>
            <p className="muted">
              Pages are for notes, plans and how-tos that everyone in the space can read, with
              files, folders and albums from the space right on the page.
            </p>
            {tree.canEdit ? (
              <button
                type="button"
                className="button"
                onClick={() => void create(null, { home: true, title: 'Home' })}
              >
                <Plus size={17} /> Make a home page
              </button>
            ) : (
              <p className="muted">People who can edit this space can add pages.</p>
            )}
          </div>
        ) : (
          <div className="empty-state">Loading…</div>
        )}
      </main>
      {showComments && page && (
        <aside className="pages-side" aria-label="Comments">
          <div className="pages-side-head">
            <strong>Comments</strong>
            <Link
              href={pageHref(page.id)}
              className="icon-btn small"
              aria-label="Close comments"
              replace
            >
              <X size={16} />
            </Link>
          </div>
          <CommentsThread
            type="pages.page"
            id={page.id}
            onError={(m) => toast.show(m, { tone: 'error' })}
          />
        </aside>
      )}
    </div>
  );
}

// --------------------------------------------------------------------- tree

const EXPANDED_KEY = 'pages.collapsed';
function useCollapsed() {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? '[]') as string[]);
    } catch {
      return new Set();
    }
  });
  const toggle = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        localStorage.setItem(EXPANDED_KEY, JSON.stringify([...next].slice(-500)));
      } catch {
        // Remembering is a convenience.
      }
      return next;
    });
  return [collapsed, toggle] as const;
}

type DropAt = { id: string; where: 'before' | 'inside' | 'after' } | null;

function PageTreePanel({
  spaceId,
  space,
  tree,
  currentId,
  onCreate,
  onMoved,
  trashOpen,
}: {
  spaceId: string;
  space: Space | null;
  tree: PageTree | null;
  currentId: string | null;
  onCreate: (parentId: string | null) => void;
  onMoved: (tree: PageTree) => void;
  trashOpen: boolean;
}) {
  const toast = useToast();
  const [collapsed, toggle] = useCollapsed();
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<PageHit[] | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<DropAt>(null);
  const kids = useMemo(() => childrenOf(tree?.pages ?? []), [tree]);
  const canEdit = tree?.canEdit ?? false;

  // Open the way to the current page.
  const path = useMemo(
    () => new Set(currentId && tree ? ancestorsOf(tree.pages, currentId).map((p) => p.id) : []),
    [currentId, tree],
  );

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setHits(null);
      return;
    }
    const t = setTimeout(() => {
      api<PageHit[]>(`/pages/search?q=${encodeURIComponent(q)}&spaceId=${spaceId}`).then(
        setHits,
        () => setHits([]),
      );
    }, 250);
    return () => clearTimeout(t);
  }, [query, spaceId]);

  const move = async (id: string, parentId: string | null, index: number) => {
    try {
      onMoved(await api<PageTree>(`/pages/${id}/move`, { body: { parentId, index } }));
    } catch (err) {
      toast.show((err as Error).message, { tone: 'error' });
    }
  };

  const drop = (target: PageSummary, where: 'before' | 'inside' | 'after') => {
    if (!dragging || dragging === target.id) return;
    if (where === 'inside') {
      void move(dragging, target.id, kids.get(target.id)?.length ?? 0);
      return;
    }
    const siblings = (kids.get(target.parentId) ?? []).filter((p) => p.id !== dragging);
    const at = siblings.findIndex((p) => p.id === target.id) + (where === 'after' ? 1 : 0);
    void move(dragging, target.parentId, Math.max(0, at));
  };

  const zone = (e: DragEvent<HTMLElement>): 'before' | 'inside' | 'after' => {
    const r = e.currentTarget.getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    return y < 0.25 ? 'before' : y > 0.75 ? 'after' : 'inside';
  };

  const renderLevel = (parentId: string | null, depth: number): React.ReactNode => {
    const list = kids.get(parentId) ?? [];
    if (list.length === 0) return null;
    return (
      <ul role={depth === 0 ? 'tree' : 'group'} aria-label={depth === 0 ? 'Pages' : undefined}>
        {list.map((p) => {
          const children = kids.get(p.id)?.length ?? 0;
          const open = children > 0 && (!collapsed.has(p.id) || path.has(p.id));
          const here = dropAt?.id === p.id ? dropAt.where : null;
          return (
            <li
              key={p.id}
              role="treeitem"
              aria-expanded={children ? open : undefined}
              aria-selected={p.id === currentId}
            >
              <div
                className={`tree-row${p.id === currentId ? ' current' : ''}${here ? ` drop-${here}` : ''}`}
                style={{ paddingLeft: 6 + depth * 14 }}
                draggable={canEdit}
                onDragStart={(e) => {
                  setDragging(p.id);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', p.title);
                }}
                onDragEnd={() => {
                  setDragging(null);
                  setDropAt(null);
                }}
                onDragOver={(e) => {
                  if (!dragging || dragging === p.id) return;
                  e.preventDefault();
                  setDropAt({ id: p.id, where: zone(e) });
                }}
                onDragLeave={() => setDropAt((d) => (d?.id === p.id ? null : d))}
                onDrop={(e) => {
                  e.preventDefault();
                  drop(p, zone(e));
                  setDropAt(null);
                  setDragging(null);
                }}
              >
                {children > 0 ? (
                  <button
                    type="button"
                    className="tree-toggle"
                    aria-label={open ? `Collapse ${p.title}` : `Expand ${p.title}`}
                    onClick={() => toggle(p.id)}
                  >
                    {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </button>
                ) : (
                  <span className="tree-toggle" />
                )}
                <Link
                  href={pageHref(p.id)}
                  className="tree-link"
                  aria-current={p.id === currentId ? 'page' : undefined}
                >
                  <span className="tree-icon">
                    {p.icon ?? (p.isHome ? <Home size={15} /> : <FileText size={15} />)}
                  </span>
                  <span className="label">{p.title}</span>
                </Link>
                {canEdit && (
                  <button
                    type="button"
                    className="icon-btn small tree-add"
                    aria-label={`New page inside ${p.title}`}
                    title="New page inside"
                    onClick={() => onCreate(p.id)}
                  >
                    <Plus size={14} />
                  </button>
                )}
              </div>
              {open && renderLevel(p.id, depth + 1)}
            </li>
          );
        })}
      </ul>
    );
  };

  return (
    <nav className="pages-tree" aria-label={`Pages in ${space?.name ?? 'this space'}`}>
      <div className="pages-tree-head">
        <Link
          href={`/files?space=${spaceId}`}
          className="pages-space"
          title="Open the space’s files"
        >
          <FolderClosed size={16} /> <span className="label">{space?.name ?? 'Space'}</span>
        </Link>
        {canEdit && (
          <button
            type="button"
            className="icon-btn small"
            aria-label="New page"
            title="New page"
            onClick={() => onCreate(null)}
          >
            <Plus size={16} />
          </button>
        )}
      </div>
      <label className="pages-search">
        <Search size={15} />
        <input
          type="search"
          placeholder="Search pages"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search pages"
        />
      </label>
      {hits ? (
        <ul className="pages-hits" aria-label="Search results">
          {hits.length === 0 && <li className="muted">No pages match.</li>}
          {hits.map((hit) => (
            <li key={hit.id}>
              <Link href={pageHref(hit.id)} onClick={() => setQuery('')}>
                <strong>
                  {hit.icon ? `${hit.icon} ` : ''}
                  {hit.title}
                </strong>
                {hit.excerpt && <span className="muted">{hit.excerpt}</span>}
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <div
          className="pages-tree-body"
          onDragOver={(e) => {
            // Below the last page: to the end of the top level.
            if (dragging && e.target === e.currentTarget) e.preventDefault();
          }}
          onDrop={(e) => {
            if (!dragging || e.target !== e.currentTarget) return;
            e.preventDefault();
            void move(dragging, null, kids.get(null)?.length ?? 0);
            setDragging(null);
          }}
        >
          {tree === null ? <p className="muted">Loading…</p> : renderLevel(null, 0)}
        </div>
      )}
      <Link
        href={`/pages?space=${spaceId}&view=trash`}
        className={`nav-link pages-trash-link${trashOpen ? ' current' : ''}`}
      >
        <Trash2 size={16} /> <span className="label">Trash</span>
      </Link>
    </nav>
  );
}

// --------------------------------------------------------------------- page

const SAVE_LABEL: Record<SaveState, string> = {
  saved: 'Saved',
  unsaved: 'Editing…',
  saving: 'Saving…',
  error: 'Not saved, retrying…',
  conflict: 'Not saved',
};

function PageScreen({
  page,
  space,
  tree,
  onChange,
  onCreateSubpage,
  showComments,
}: {
  page: Page;
  space: Space | null;
  tree: PageSummary[];
  onChange: (page: Page) => void;
  onCreateSubpage: () => void;
  showComments: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const editor = useRef<PageEditorHandle>(null);
  const [status, setStatus] = useState<SaveState>('saved');
  const [title, setTitle] = useState(page.title);
  const [history, setHistory] = useState(false);
  const [confirmTrash, setConfirmTrash] = useState(false);
  const crumbs = useMemo(() => ancestorsOf(tree, page.id), [tree, page.id]);
  const subpages = useMemo(() => childrenOf(tree).get(page.id) ?? [], [tree, page.id]);

  useEffect(() => setTitle(page.title), [page.title]);

  const patch = async (body: Record<string, unknown>) => {
    try {
      onChange(await api<Page>(`/pages/${page.id}`, { method: 'PATCH', body }));
    } catch (err) {
      toast.show((err as Error).message, { tone: 'error' });
    }
  };
  const saveTitle = () => {
    const t = title.replace(/\s+/g, ' ').trim();
    if (!t) setTitle(page.title);
    else if (t !== page.title) void patch({ title: t });
  };

  const exportAs = async (kind: 'md' | 'html') => {
    await editor.current?.flush();
    const doc = editor.current?.json() ?? page.content;
    const name = fileNameFor(page.title);
    if (kind === 'md')
      saveText(`${name}.md`, toMarkdown(page.title, doc, location.origin), 'text/markdown');
    else
      saveText(
        `${name}.html`,
        toHtmlDocument(page.title, editor.current?.html() ?? '', location.origin),
        'text/html',
      );
  };

  const menu: MenuEntry[] = [
    {
      label: 'Copy link',
      icon: <Link2 size={16} />,
      onSelect: () =>
        void navigator.clipboard
          .writeText(`${location.origin}${pageHref(page.id)}`)
          .then(() => toast.show('Link copied. It opens for people who can see this space.')),
    },
    { label: 'Version history', icon: <History size={16} />, onSelect: () => setHistory(true) },
    {
      label: 'Download as Markdown',
      icon: <Download size={16} />,
      onSelect: () => void exportAs('md'),
    },
    {
      label: 'Download as HTML',
      icon: <Download size={16} />,
      onSelect: () => void exportAs('html'),
    },
    ...(page.canEdit
      ? ([
          'separator',
          {
            label: page.isHome ? 'Stop using as home page' : 'Use as the space’s home page',
            icon: <Home size={16} />,
            onSelect: () =>
              void api<Page>(`/pages/${page.id}/home`, {
                method: 'PUT',
                body: { home: !page.isHome },
              }).then(
                (p) => {
                  onChange(p);
                  // The sidebar's link to the space opens on its home page.
                  router.refresh();
                },
                (e: Error) => toast.show(e.message, { tone: 'error' }),
              ),
          },
          { label: 'New page inside', icon: <Plus size={16} />, onSelect: onCreateSubpage },
          'separator',
          {
            label: 'Move to trash',
            icon: <Trash2 size={16} />,
            danger: true,
            onSelect: () => setConfirmTrash(true),
          },
        ] satisfies MenuEntry[])
      : []),
  ];

  return (
    <article className="page-screen">
      <header className="page-bar">
        <ol className="page-crumbs" aria-label="Where this page is">
          <li>
            <Link href={`/pages?space=${page.spaceId}`}>{space?.name ?? 'Pages'}</Link>
          </li>
          {crumbs.map((c) => (
            <li key={c.id}>
              <ChevronRight size={14} />
              <Link href={pageHref(c.id)}>{c.title}</Link>
            </li>
          ))}
        </ol>
        <span className="grow" />
        {/* Who else has this page open (CLOUD-50). */}
        <PresenceAvatars topic={`page:${page.id}`} />
        {page.canEdit && (
          <span className={`save-state ${status}`} aria-live="polite">
            {SAVE_LABEL[status]}
          </span>
        )}
        <Link
          href={showComments ? pageHref(page.id) : `${pageHref(page.id)}&comments=1`}
          className="icon-btn"
          aria-label={showComments ? 'Hide comments' : 'Comments'}
          title="Comments"
          aria-pressed={showComments}
          replace
        >
          <MessageSquare size={18} />
        </Link>
        <DropdownMenuButton
          entries={menu}
          trigger={
            <button type="button" className="icon-btn" aria-label="Page actions">
              <MoreHorizontal size={18} />
            </button>
          }
        />
      </header>

      <div className="page-paper">
        <div className="page-title-row">
          {page.canEdit ? (
            <DropdownMenuButton
              align="start"
              entries={[
                ...ICONS.map((i) => ({ label: i, onSelect: () => void patch({ icon: i }) })),
                ...(page.icon
                  ? ([
                      'separator',
                      { label: 'No icon', onSelect: () => void patch({ icon: null }) },
                    ] satisfies MenuEntry[])
                  : []),
              ]}
              trigger={
                <button
                  type="button"
                  className="page-icon-btn"
                  aria-label={page.icon ? 'Change icon' : 'Add an icon'}
                  title="Icon"
                >
                  {page.icon ?? <SmilePlus size={22} />}
                </button>
              }
            />
          ) : (
            page.icon && <span className="page-icon-btn">{page.icon}</span>
          )}
          {page.canEdit ? (
            <input
              className="page-title"
              value={title}
              aria-label="Title"
              maxLength={300}
              onChange={(e) => setTitle(e.target.value)}
              onBlur={saveTitle}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  (e.target as HTMLInputElement).blur();
                }
              }}
            />
          ) : (
            <h1 className="page-title">{page.title}</h1>
          )}
        </div>
        <p className="page-meta muted">
          {page.isHome && (
            <span className="pill">
              <Home size={12} /> Home page
            </span>
          )}
          {page.updatedBy
            ? `Edited ${relativeTime(page.updatedAt)} by ${page.updatedBy.name}`
            : `Created ${relativeTime(page.createdAt)}`}
          {!page.canEdit && ' · You can read this page'}
        </p>

        <PageEditor
          ref={editor}
          page={page}
          spaceName={space?.name ?? 'This space'}
          onStatus={setStatus}
          onSaved={onChange}
        />

        {subpages.length > 0 && (
          <section className="page-subpages" aria-label="Pages inside this one">
            <h2>Pages inside</h2>
            <ul>
              {subpages.map((s) => (
                <li key={s.id}>
                  <Link href={pageHref(s.id)}>
                    <span className="tree-icon">{s.icon ?? <FileText size={15} />}</span> {s.title}
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      <VersionsDialog
        open={history}
        onOpenChange={setHistory}
        page={page}
        onRestored={(p) => {
          onChange(p);
          setHistory(false);
          toast.show('Restored. The version you replaced is still in the history.');
        }}
      />
      <Dialog
        open={confirmTrash}
        onOpenChange={setConfirmTrash}
        title={`Move “${page.title}” to the trash?`}
        description={
          subpages.length
            ? 'The pages inside it go with it. You can restore them from the trash.'
            : 'You can restore it from the trash.'
        }
      >
        <div className="dialog-footer">
          <span className="grow" />
          <button type="button" className="button secondary" onClick={() => setConfirmTrash(false)}>
            Cancel
          </button>
          <button
            type="button"
            className="button danger"
            onClick={() =>
              void (async () => {
                setConfirmTrash(false);
                await editor.current?.flush();
                try {
                  await api(`/pages/${page.id}/trash`, { method: 'POST' });
                  router.push(
                    page.parentId ? pageHref(page.parentId) : `/pages?space=${page.spaceId}`,
                  );
                } catch (err) {
                  toast.show((err as Error).message, { tone: 'error' });
                }
              })()
            }
          >
            Move to trash
          </button>
        </div>
      </Dialog>
    </article>
  );
}

// ----------------------------------------------------------------- history

function VersionsDialog({
  open,
  onOpenChange,
  page,
  onRestored,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  page: Page;
  onRestored: (page: Page) => void;
}) {
  const toast = useToast();
  const [versions, setVersions] = useState<PageVersion[] | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const preview = useEditor({
    immediatelyRender: false,
    editable: false,
    extensions: pageExtensions(null),
    content: '',
    editorProps: { attributes: { class: 'page-content', 'aria-label': 'This version' } },
  });

  useEffect(() => {
    if (!open) return;
    setVersions(null);
    setChosen(null);
    api<PageVersion[]>(`/pages/${page.id}/versions`).then(
      (v) => {
        setVersions(v);
        setChosen(v[0]?.id ?? null);
      },
      (e: Error) => toast.show(e.message, { tone: 'error' }),
    );
  }, [open, page.id, toast]);

  useEffect(() => {
    if (!chosen || !preview) return;
    api<{ title: string; content: Page['content'] }>(`/pages/${page.id}/versions/${chosen}`).then(
      (v) => preview.commands.setContent(v.content, { emitUpdate: false }),
      () => {},
    );
  }, [chosen, preview, page.id]);

  const current = versions?.[0]?.id;
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Version history" wide>
      {versions?.length === 0 ? (
        <p className="muted">No earlier versions yet. Each editing session is kept as a version.</p>
      ) : (
        <div className="versions-layout">
          <ul className="versions-list">
            {versions === null && <li className="muted">Loading…</li>}
            {versions?.map((v) => (
              <li key={v.id}>
                <button
                  type="button"
                  aria-pressed={v.id === chosen}
                  onClick={() => setChosen(v.id)}
                >
                  <strong>{new Date(v.updatedAt).toLocaleString()}</strong>
                  <span className="muted">
                    {v.author?.name ?? 'Someone'}
                    {v.id === current ? ' · current' : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <div className="versions-preview page-paper">
            <EditorContent editor={preview} />
          </div>
        </div>
      )}
      <div className="dialog-footer">
        <span className="grow" />
        <button type="button" className="button secondary" onClick={() => onOpenChange(false)}>
          Close
        </button>
        {page.canEdit && chosen && chosen !== current && (
          <button
            type="button"
            className="button"
            onClick={() =>
              void (async () => {
                try {
                  onRestored(
                    await api<Page>(`/pages/${page.id}/versions/${chosen}/restore`, {
                      method: 'POST',
                    }),
                  );
                } catch (err) {
                  toast.show(
                    err instanceof ApiError && err.status === 409
                      ? 'Someone just changed the page. Try again.'
                      : (err as Error).message,
                    { tone: 'error' },
                  );
                }
              })()
            }
          >
            <RotateCcw size={16} /> Restore this version
          </button>
        )}
      </div>
    </Dialog>
  );
}

// ------------------------------------------------------------------- trash

function PagesTrash({
  spaceId,
  canEdit,
  onChanged,
}: {
  spaceId: string;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const toast = useToast();
  const router = useRouter();
  const [items, setItems] = useState<TrashedPage[] | null>(null);
  const [deleting, setDeleting] = useState<TrashedPage | null>(null);
  const load = useCallback(
    () => api<TrashedPage[]>(`/pages/trash?spaceId=${spaceId}`).then(setItems, () => setItems([])),
    [spaceId],
  );
  useEffect(() => {
    void load();
  }, [load]);
  useLive([`pages:${spaceId}`], () => void load(), 500);

  return (
    <section className="page-screen">
      <header className="page-bar">
        <h1 className="page-bar-title">
          <Trash2 size={20} /> Pages in the trash
        </h1>
      </header>
      <div className="page-paper">
        {items === null && <p className="muted">Loading…</p>}
        {items?.length === 0 && <p className="muted">The trash is empty.</p>}
        <ul className="trash-list">
          {items?.map((t) => (
            <li key={t.id}>
              <span className="tree-icon">{t.icon ?? <FileText size={16} />}</span>
              <span className="grow">
                <strong>{t.title}</strong>
                <span className="muted">
                  {' '}
                  · trashed {relativeTime(t.trashedAt)}
                  {t.subpages
                    ? ` with ${t.subpages} page${t.subpages === 1 ? '' : 's'} inside`
                    : ''}
                </span>
              </span>
              {canEdit && (
                <>
                  <button
                    type="button"
                    className="button secondary small"
                    onClick={() =>
                      void (async () => {
                        try {
                          await api(`/pages/${t.id}/restore`, { method: 'POST' });
                          onChanged();
                          router.push(pageHref(t.id));
                        } catch (err) {
                          toast.show((err as Error).message, { tone: 'error' });
                        }
                      })()
                    }
                  >
                    <RotateCcw size={15} /> Restore
                  </button>
                  <button
                    type="button"
                    className="button danger small"
                    onClick={() => setDeleting(t)}
                  >
                    Delete for good
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      </div>
      <Dialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete “${deleting?.title ?? ''}” for good?`}
        description="This can’t be undone. Its history and comments go too."
      >
        <div className="dialog-footer">
          <span className="grow" />
          <button type="button" className="button secondary" onClick={() => setDeleting(null)}>
            Cancel
          </button>
          <button
            type="button"
            className="button danger"
            onClick={() =>
              void (async () => {
                const t = deleting;
                setDeleting(null);
                if (!t) return;
                try {
                  await api(`/pages/${t.id}`, { method: 'DELETE' });
                  await load();
                } catch (err) {
                  toast.show((err as Error).message, { tone: 'error' });
                }
              })()
            }
          >
            Delete for good
          </button>
        </div>
      </Dialog>
    </section>
  );
}
