'use client';

import Link from 'next/link';
import {
  Activity as ActivityIcon,
  PackageOpen,
  ArrowUpDown,
  ChevronRight,
  Download,
  Eye,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FileText,
  History,
  Images,
  LayoutTemplate,
  MessageSquare,
  LayoutGrid,
  List as ListIcon,
  Pencil,
  Plus,
  Presentation,
  RotateCcw,
  Search,
  Settings,
  Share2,
  Sheet,
  Trash2,
  Upload,
  X,
  Puzzle,
  BookOpen,
} from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { Dialog, DropdownMenuButton, useToast, type MenuEntry } from '../../../components/ui';
import type { ExtensionContribution } from '@keepbox/contracts';
import { appliesTo, ExtensionFrame, ExtensionView, useExtensions } from '../../../lib/extensions';
import { api, ApiError } from '../../../lib/api';
import { idParam } from '../../../lib/ids';
import { useLive } from '../../../lib/realtime';
import { CommentsThread } from '../../../components/comments';
import { ActivityList } from '../../../components/activity';
import { PresenceAvatars } from '../../../components/presence';
import { FileIcon } from '../../../components/file-icon';
import { formatDate, formatSize } from './format';
import { ConfirmDialog, MoveDialog, NameDialog } from './dialogs';
import { AddToPhotosDialog, canAddToPhotos } from './add-to-photos';
import { ShareDialog } from './share-dialog';
import { startUpload } from './uploader';
import { UploadPanel, type UploadItem } from './upload-panel';
import { ExtractPanel, useExtractJobs, type ExtractJob } from './extract-panel';
import { VersionsDialog } from './versions-dialog';
import { Viewer } from './viewer';
import {
  OfficeEditor,
  opensInOffice,
  TemplateDialog,
  useOfficeCapabilities,
} from './office-editor';
import { Grid, List, sortItems, type ItemHandlers, type Sort, type SortKey } from './views';
import { contentUrl, fileKind, type FileNode, type Space } from './types';

const INTERNAL = 'application/x-cloud-nodes';
const canEdit = (role: Space['role'] | undefined) =>
  role === undefined || role === 'editor' || role === 'owner';
const isMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

function readPref<T extends string>(key: string, fallback: T): T {
  try {
    return (localStorage.getItem(key) as T | null) ?? fallback;
  } catch {
    return fallback;
  }
}

type DialogState =
  | { kind: 'none' }
  | { kind: 'new-folder' }
  | { kind: 'rename'; node: FileNode }
  | { kind: 'move'; nodes: FileNode[] }
  | { kind: 'versions'; node: FileNode }
  | { kind: 'share'; node: FileNode }
  | { kind: 'photos'; nodes: FileNode[] }
  | { kind: 'template' }
  | { kind: 'delete'; nodes: FileNode[] };

export function Explorer({ spaces }: { spaces: Space[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const toast = useToast();

  const personal = spaces.find((s) => s.kind === 'personal');
  const view = params.get('view');
  const mode =
    view === 'shared'
      ? 'shared'
      : view === 'trash'
        ? 'trash'
        : view === 'recent'
          ? 'recent'
          : 'files';
  const spaceId = idParam(params.get('space')) ?? personal?.id ?? '';
  const folderId = idParam(params.get('folder'));
  const space = spaces.find((s) => s.id === spaceId);
  // A folder inside someone else's space, reached from "Shared with me".
  const viaShare = mode === 'files' && !space;
  const editable = mode === 'files' && canEdit(space?.role);

  const [items, setItems] = useState<FileNode[] | null>(null);
  const [crumbs, setCrumbs] = useState<{ id: string; name: string }[]>([]);
  /** The item whose details sidebar (comments) is open. */
  const [details, setDetails] = useState<FileNode | null>(null);
  /** Comments, activity, or an extension's panel (`ext:<extension>:<panel>`). */
  const [detailsTab, setDetailsTab] = useState<string>('comments');
  // Extensions (CLOUD-55): "Open with…", item actions and sidebar panels.
  const contributions = useExtensions();
  const [extensionRun, setExtensionRun] = useState<{
    c: ExtensionContribution;
    nodes: FileNode[];
  } | null>(null);
  const panelKey = (c: ExtensionContribution) => `ext:${c.extensionId}:${c.id}`;
  const [commentCounts, setCommentCounts] = useState<
    Record<string, { total: number; unread: number }>
  >({});
  /** The open folder was trashed, deleted or unshared (possibly by someone else, just now). */
  const [gone, setGone] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchor = useRef<number | null>(null);
  const [layout, setLayout] = useState<'grid' | 'list'>('grid');
  const [sort, setSort] = useState<Sort>({ key: 'name', dir: 'asc' });
  // Recent documents read newest first.
  useEffect(() => {
    setSort(mode === 'recent' ? { key: 'modified', dir: 'desc' } : { key: 'name', dir: 'asc' });
  }, [mode]);
  const [filter, setFilter] = useState('');
  const [dialog, setDialog] = useState<DialogState>({ kind: 'none' });
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  /** A document open in the office editor (CLOUD-28). */
  const [editing, setEditing] = useState<FileNode | null>(null);
  const office = useOfficeCapabilities();
  /** Zip archives being extracted on the server (CLOUD-51). */
  const extracts = useExtractJobs();
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const uploadSeq = useRef(0);
  const [dragging, setDragging] = useState<Set<string>>(new Set());
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [externalDrag, setExternalDrag] = useState(false);
  const dragDepth = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setLayout(readPref('cloud.layout', 'grid'));
  }, []);
  const chooseLayout = (l: 'grid' | 'list') => {
    setLayout(l);
    try {
      localStorage.setItem('cloud.layout', l);
    } catch {
      // preference only
    }
  };

  const go = useCallback(
    (next: Record<string, string | null>) => {
      const qs = new URLSearchParams(params.toString());
      for (const [k, v] of Object.entries(next)) {
        if (v === null) qs.delete(k);
        else qs.set(k, v);
      }
      router.push(`${pathname}?${qs.toString()}`);
    },
    [params, pathname, router],
  );

  const load = useCallback(async () => {
    try {
      const url =
        mode === 'shared'
          ? '/files/shared'
          : mode === 'recent'
            ? '/office/recent'
            : mode === 'trash'
              ? `/files/trash?spaceId=${spaceId}`
              : `/files?spaceId=${spaceId}${folderId ? `&parentId=${folderId}` : ''}`;
      setItems(await api<FileNode[]>(url));
    } catch (err) {
      if (folderId && err instanceof ApiError && (err.status === 404 || err.status === 403)) {
        setGone(true);
      } else {
        toast.show((err as Error).message, { tone: 'error' });
      }
      setItems([]);
    }
  }, [mode, spaceId, folderId, toast]);

  useEffect(() => {
    setItems(null);
    setSelected(new Set());
    setFilter('');
    setGone(false);
    void load();
  }, [load]);

  const loadCrumbs = useCallback(() => {
    if (!folderId || mode !== 'files') {
      setCrumbs([]);
      return;
    }
    api<{ node: FileNode; ancestors: { id: string; name: string }[] }>(`/files/${folderId}`)
      .then((r) => {
        setGone(r.node.trashedAt !== null);
        setCrumbs([...r.ancestors, { id: r.node.id, name: r.node.name }]);
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && (err.status === 404 || err.status === 403)) setGone(true);
        setCrumbs([]);
      });
  }, [folderId, mode]);
  useEffect(loadCrumbs, [loadCrumbs]);

  // Changes by anyone (other people, other tabs, WebDAV, office saves) show up without a reload.
  useLive(
    mode === 'files' && spaceId
      ? [`files:${spaceId}:${folderId ?? 'root'}`, ...(folderId ? [`node:${folderId}`] : [])]
      : mode === 'trash' && spaceId
        ? [`trash:${spaceId}`]
        : mode === 'shared'
          ? ['shared']
          : null,
    () => {
      void load();
      // The folder itself may have been renamed, moved or trashed.
      if (mode === 'files' && folderId) loadCrumbs();
    },
  );

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = items ?? [];
    return sortItems(q ? list.filter((n) => n.name.toLowerCase().includes(q)) : list, sort);
  }, [items, filter, sort]);

  const viewable = useMemo(() => visible.filter((n) => n.kind === 'file'), [visible]);

  // Links from notifications and emails (CLOUD-48): /files?open=<id>[&panel=comments]
  // finds where the item lives for this person and shows it there.
  const openParam = idParam(params.get('open'));
  useEffect(() => {
    if (!openParam) return;
    let live = true;
    const replace = (next: Record<string, string | null>) => {
      const qs = new URLSearchParams(params.toString());
      for (const [k, v] of Object.entries(next)) {
        if (v === null) qs.delete(k);
        else qs.set(k, v);
      }
      router.replace(`${pathname}?${qs.toString()}`);
    };
    void (async () => {
      try {
        const { node } = await api<{ node: FileNode }>(`/files/${openParam}`);
        if (!live) return;
        if (node.trashedAt) {
          toast.show(`“${node.name}” is in the trash`);
          replace({ open: null, panel: null, view: 'trash', space: node.spaceId, folder: null });
          return;
        }
        const panel = params.get('panel');
        const mine = spaces.some((sp) => sp.id === node.spaceId);
        if (node.kind === 'folder' && panel !== 'comments') {
          replace({ open: null, view: null, space: node.spaceId, folder: node.id });
          return;
        }
        // Show it in its folder when that folder is visible, else in Shared with me.
        const parentVisible = node.parentId
          ? await api(`/files/${node.parentId}`).then(
              () => true,
              () => false,
            )
          : mine;
        if (!live) return;
        replace({
          open: null,
          item: node.id,
          panel,
          ...(parentVisible
            ? { view: null, space: node.spaceId, folder: node.parentId }
            : { view: 'shared', space: null, folder: null }),
        });
      } catch {
        if (!live) return;
        toast.show('That item is no longer available', { tone: 'error' });
        replace({ open: null, panel: null });
      }
    })();
    return () => {
      live = false;
    };
    // Resolves once per link; the other values are read at that moment.
  }, [openParam]);

  // …then highlights it, or opens its comments.
  const itemParam = params.get('item');
  const handledItem = useRef<string | null>(null);
  useEffect(() => {
    if (!itemParam || !items || handledItem.current === itemParam) return;
    const node = items.find((n) => n.id === itemParam);
    if (!node) return;
    handledItem.current = itemParam;
    if (params.get('panel') === 'comments') {
      setDetailsTab('comments');
      setDetails(node);
    } else setSelected(new Set([node.id]));
    requestAnimationFrame(() =>
      document
        .querySelector(`[data-node-id="${node.id}"]`)
        ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }),
    );
  }, [itemParam, items, params]);

  // Comment badges (CLOUD-47). Listings refresh live when someone comments.
  const loadCounts = useCallback(() => {
    if (!items || items.length === 0 || mode === 'trash') {
      setCommentCounts({});
      return;
    }
    api<Record<string, { total: number; unread: number }>>('/comments/counts', {
      body: { type: 'files.node', ids: items.slice(0, 1000).map((n) => n.id) },
    }).then(setCommentCounts, () => setCommentCounts({}));
  }, [items, mode]);
  useEffect(loadCounts, [loadCounts]);
  // Keep the sidebar's item current (renamed live), and close it if the item is gone.
  useEffect(() => {
    if (!details || !items) return;
    const now = items.find((n) => n.id === details.id);
    if (now && now !== details) setDetails(now);
  }, [items, details]);

  const selectedNodes = visible.filter((n) => selected.has(n.id));

  const rootLabel =
    mode === 'shared' || viaShare
      ? 'Shared with me'
      : mode === 'recent'
        ? 'Recent documents'
        : mode === 'trash'
          ? 'Trash'
          : space?.kind === 'personal'
            ? 'My files'
            : (space?.name ?? 'Files');

  /* ---- actions ------------------------------------------------------------ */

  const open = (node: FileNode) => {
    if (mode === 'trash') return;
    if (node.kind === 'folder') {
      go({ view: null, space: node.spaceId, folder: node.id });
      return;
    }
    // Documents, spreadsheets and presentations open in the office editor when there is one.
    if (opensInOffice(office, node.name)) {
      setEditing(node);
      return;
    }
    setViewerIndex(viewable.findIndex((n) => n.id === node.id));
  };

  /** A new document, spreadsheet or presentation here, opened straight away (CLOUD-29). */
  const createDocument = async (input: { kind?: string; templateId?: string; name?: string }) => {
    if (!spaceId) return;
    try {
      const node = await api<FileNode>('/office/documents', {
        body: { spaceId, parentId: folderId ?? null, ...input },
      });
      void load();
      setEditing(node);
    } catch (err) {
      toast.show((err as Error).message, { tone: 'error' });
    }
  };

  /** One file downloads as itself; folders and multiple items come as one zip. */
  const download = (nodes: FileNode[]) => {
    if (!nodes.length) return;
    const a = document.createElement('a');
    if (nodes.length === 1 && nodes[0]!.kind === 'file') {
      a.href = contentUrl(nodes[0]!.id);
      a.download = nodes[0]!.name;
    } else {
      a.href = `/api/v1/files/archive?ids=${nodes.map((n) => n.id).join(',')}`;
    }
    a.click();
  };

  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

  const trash = async (nodes: FileNode[]) => {
    const done: FileNode[] = [];
    for (const n of nodes) {
      await api(`/files/${n.id}/trash`, { method: 'POST' })
        .then(() => done.push(n))
        .catch((err: Error) => toast.show(`${n.name}: ${err.message}`, { tone: 'error' }));
    }
    setSelected(new Set());
    await load();
    if (done.length) {
      toast.show(
        done.length === 1
          ? `“${done[0]!.name}” moved to trash`
          : `${plural(done.length, 'item')} moved to trash`,
        {
          action: {
            label: 'Undo',
            run: () =>
              void Promise.all(
                done.map((n) => api(`/files/${n.id}/restore`, { method: 'POST' })),
              ).then(load),
          },
        },
      );
    }
  };

  const move = async (nodes: FileNode[], target: string | null) => {
    const moving = nodes.filter((n) => n.id !== target && n.parentId !== target);
    if (!moving.length) return;
    const done: FileNode[] = [];
    for (const n of moving) {
      await api(`/files/${n.id}`, { method: 'PATCH', body: { parentId: target } })
        .then(() => done.push(n))
        .catch((err: Error) => toast.show(`${n.name}: ${err.message}`, { tone: 'error' }));
    }
    setSelected(new Set());
    await load();
    if (done.length) {
      toast.show(
        done.length === 1 ? `Moved “${done[0]!.name}”` : `Moved ${plural(done.length, 'item')}`,
        {
          action: {
            label: 'Undo',
            run: () =>
              void Promise.all(
                done.map((n) =>
                  api(`/files/${n.id}`, { method: 'PATCH', body: { parentId: n.parentId } }),
                ),
              ).then(load),
          },
        },
      );
    }
  };

  const restore = async (nodes: FileNode[]) => {
    for (const n of nodes) {
      await api(`/files/${n.id}/restore`, { method: 'POST' }).catch((err: Error) =>
        toast.show(err.message, { tone: 'error' }),
      );
    }
    setSelected(new Set());
    toast.show(
      nodes.length === 1
        ? `“${nodes[0]!.name}” restored`
        : `${plural(nodes.length, 'item')} restored`,
    );
    await load();
  };

  const deleteForever = async (nodes: FileNode[]) => {
    for (const n of nodes) {
      await api(`/files/${n.id}`, { method: 'DELETE' }).catch((err: Error) =>
        toast.show(err.message, { tone: 'error' }),
      );
    }
    setSelected(new Set());
    await load();
  };

  const uploadFiles = (files: File[], parentId: string | null) => {
    if (!editable || !spaceId) return;
    for (const file of files) {
      const id = ++uploadSeq.current;
      const handle = startUpload(spaceId, parentId, file, (loaded, total, note) =>
        setUploads((u) =>
          u.map((x) =>
            x.id === id ? { ...x, loaded, total, ...(note ? { note } : { note: '' }) } : x,
          ),
        ),
      );
      setUploads((u) => [...u, { id, name: file.name, loaded: 0, total: file.size, handle, file }]);
      handle.done
        .then(() => {
          setUploads((u) =>
            u.map((x) => (x.id === id ? { ...x, done: true, loaded: x.total, note: '' } : x)),
          );
          if (parentId === folderId) void load();
        })
        .catch((err: Error) => {
          if (err.name === 'AbortError') setUploads((u) => u.filter((x) => x.id !== id));
          else setUploads((u) => u.map((x) => (x.id === id ? { ...x, error: err.message } : x)));
        });
    }
  };

  /* ---- menus --------------------------------------------------------------------- */

  const menuFor = (node: FileNode): MenuEntry[] => {
    const targets = selected.has(node.id) && selected.size > 1 ? selectedNodes : [node];
    const many = targets.length > 1;
    if (mode === 'trash') {
      return [
        {
          label: many ? `Restore ${targets.length} items` : 'Restore',
          icon: <RotateCcw size={16} />,
          onSelect: () => void restore(targets),
        },
        ...(space?.role === 'owner'
          ? ([
              'separator',
              {
                label: 'Delete forever',
                icon: <Trash2 size={16} />,
                danger: true,
                onSelect: () => setDialog({ kind: 'delete', nodes: targets }),
              },
            ] as MenuEntry[])
          : []),
      ];
    }
    const entries: MenuEntry[] = [];
    if (!many) {
      entries.push(
        node.kind === 'folder'
          ? {
              label: 'Open',
              icon: <FolderOpen size={16} />,
              onSelect: () => open(node),
              shortcut: '↵',
            }
          : {
              label: 'Preview',
              icon: <Eye size={16} />,
              onSelect: () => open(node),
              shortcut: '↵',
            },
      );
    }
    for (const c of contributions)
      if (c.kind === 'fileHandler' && appliesTo(c, targets))
        entries.push({
          label: `Open with ${c.title}`,
          icon: <Puzzle size={16} />,
          onSelect: () => setExtensionRun({ c, nodes: targets }),
        });
    entries.push({
      label: targets.length === 1 && targets[0]!.kind === 'file' ? 'Download' : 'Download as zip',
      icon: <Download size={16} />,
      onSelect: () => download(targets),
    });
    // Unzipping, built in (CLOUD-51): on the server, into a folder beside the archive.
    if (!many && node.kind === 'file' && /\.zip$/i.test(node.name) && (editable || viaShare)) {
      entries.push({
        label: 'Extract here',
        icon: <PackageOpen size={16} />,
        onSelect: () =>
          void api<ExtractJob>(`/files/${node.id}/extract`, { method: 'POST' }).then(
            (job) => extracts.add(job),
            (err: Error) => toast.show(err.message, { tone: 'error' }),
          ),
      });
    }
    for (const c of contributions)
      if (c.kind === 'itemAction' && appliesTo(c, targets))
        entries.push({
          label: many ? `${c.title} (${targets.length} items)` : c.title,
          icon: <Puzzle size={16} />,
          onSelect: () => setExtensionRun({ c, nodes: targets }),
        });
    if (canAddToPhotos(targets)) {
      entries.push({
        label: 'Add to Photos…',
        icon: <Images size={16} />,
        onSelect: () => setDialog({ kind: 'photos', nodes: targets }),
      });
    }
    if (!many && (editable || viaShare)) {
      entries.push({
        label: 'Share…',
        icon: <Share2 size={16} />,
        onSelect: () => setDialog({ kind: 'share', node }),
      });
    }
    if (editable || viaShare) {
      entries.push('separator');
      if (!many)
        entries.push({
          label: 'Rename',
          icon: <Pencil size={16} />,
          onSelect: () => setDialog({ kind: 'rename', node }),
          shortcut: 'F2',
        });
      if (editable)
        entries.push({
          label: 'Move to…',
          icon: <FolderInput size={16} />,
          onSelect: () => setDialog({ kind: 'move', nodes: targets }),
        });
    }
    if (!many) {
      entries.push(
        {
          label: 'Comments',
          icon: <MessageSquare size={16} />,
          onSelect: () => {
            setDetailsTab('comments');
            setDetails(node);
          },
        },
        {
          label: 'Activity',
          icon: <ActivityIcon size={16} />,
          onSelect: () => {
            setDetailsTab('activity');
            setDetails(node);
          },
        },
      );
    }
    if (!many && node.kind === 'file') {
      entries.push({
        label: 'Version history',
        icon: <History size={16} />,
        onSelect: () => setDialog({ kind: 'versions', node }),
      });
    }
    if (editable || viaShare) {
      entries.push('separator', {
        label: many ? `Move ${targets.length} items to trash` : 'Move to trash',
        icon: <Trash2 size={16} />,
        danger: true,
        onSelect: () => void trash(targets),
        shortcut: isMac() ? '⌫' : 'Del',
      });
    }
    return entries;
  };

  /* ---- selection ---------------------------------------------------------------- */

  /**
   * Clicking an item opens it (folder or viewer), like Nextcloud and ownCloud.
   * Selection only happens through the checkboxes, or Ctrl/⌘-click as a shortcut.
   */
  const onItemClick = (e: MouseEvent, node: FileNode, index: number) => {
    e.stopPropagation();
    // A choice in the item's own menu (Rename, Extract here…) is rendered in a
    // portal but still bubbles here through React: do just that, don't open it.
    if (!(e.currentTarget as Node).contains(e.target as Node)) return;
    if (e.metaKey || e.ctrlKey) {
      onToggle(node, index, false);
      return;
    }
    open(node);
  };

  const onToggle = (node: FileNode, index: number, range: boolean) => {
    if (range && anchor.current !== null) {
      const [a, b] = [Math.min(anchor.current, index), Math.max(anchor.current, index)];
      const ids = visible.slice(a, b + 1).map((n) => n.id);
      setSelected((s) => new Set([...s, ...ids]));
      anchor.current = index;
      return;
    }
    anchor.current = index;
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(node.id)) next.delete(node.id);
      else next.add(node.id);
      return next;
    });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement).closest('input, textarea, [role="dialog"], [role="menu"]'))
      return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      setSelected(new Set(visible.map((n) => n.id)));
    } else if (e.key === 'Escape') {
      setSelected(new Set());
    } else if (
      (e.key === 'Delete' || e.key === 'Backspace') &&
      selectedNodes.length &&
      (editable || viaShare)
    ) {
      e.preventDefault();
      void trash(selectedNodes);
    } else if (e.key === 'Enter' && selectedNodes.length === 1) {
      open(selectedNodes[0]!);
    } else if (e.key === 'F2' && selectedNodes.length === 1 && (editable || viaShare)) {
      setDialog({ kind: 'rename', node: selectedNodes[0]! });
    }
  };

  /* ---- drag and drop ------------------------------------------------------------- */

  const isInternal = (e: DragEvent) => e.dataTransfer.types.includes(INTERNAL);
  const isExternal = (e: DragEvent) => e.dataTransfer.types.includes('Files') && !isInternal(e);

  const handlers: ItemHandlers = {
    selected,
    dropTarget,
    dragging,
    onClick: onItemClick,
    onOpen: open,
    onToggle,
    menuFor,
    onContextMenu: () => {},
    draggable: editable,
    onDragStart: (e, node) => {
      const ids = selected.has(node.id) ? [...selected] : [node.id];
      e.dataTransfer.setData(INTERNAL, JSON.stringify(ids));
      e.dataTransfer.effectAllowed = 'move';
      setDragging(new Set(ids));
    },
    onDragEnd: () => {
      setDragging(new Set());
      setDropTarget(null);
    },
    onDragOverItem: (e, folder) => {
      if ((isInternal(e) && !dragging.has(folder.id)) || (isExternal(e) && editable)) {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = isInternal(e) ? 'move' : 'copy';
        setDropTarget(folder.id);
      }
    },
    onDragLeaveItem: (folder) => setDropTarget((t) => (t === folder.id ? null : t)),
    onDropOnItem: (e, folder) => {
      e.preventDefault();
      e.stopPropagation();
      setDropTarget(null);
      setExternalDrag(false);
      dragDepth.current = 0;
      if (isInternal(e)) {
        const ids = JSON.parse(e.dataTransfer.getData(INTERNAL)) as string[];
        void move(
          visible.filter((n) => ids.includes(n.id)),
          folder.id,
        );
      } else if (e.dataTransfer.files.length) {
        uploadFiles([...e.dataTransfer.files], folder.id);
        toast.show(`Uploading to “${folder.name}”`);
      }
    },
    showTrashedAt: mode === 'trash',
    ...(mode !== 'trash' && {
      comments: commentCounts,
      onShowComments: (node: FileNode) => {
        setDetailsTab('comments');
        setDetails(node);
      },
    }),
  };

  const crumbDrop = (target: string | null, key: string) => ({
    onDragOver: (e: DragEvent) => {
      if (isInternal(e) && editable && target !== folderId) {
        e.preventDefault();
        setDropTarget(key);
      }
    },
    onDragLeave: () => setDropTarget((t) => (t === key ? null : t)),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      setDropTarget(null);
      const ids = JSON.parse(e.dataTransfer.getData(INTERNAL) || '[]') as string[];
      void move(
        visible.filter((n) => ids.includes(n.id)),
        target,
      );
    },
  });

  /* ---- render ---------------------------------------------------------------------- */

  const header = (
    <div className="explorer-header">
      <div className="header-row">
        <ol className="crumbs" aria-label="Location">
          <li>
            {crumbs.length === 0 ? (
              <span aria-current="page">{rootLabel}</span>
            ) : (
              <button
                type="button"
                className={dropTarget === 'crumb-root' ? 'drop-target' : undefined}
                onClick={() =>
                  viaShare
                    ? go({ view: 'shared', space: null, folder: null })
                    : go({ folder: null })
                }
                {...(!viaShare && crumbDrop(null, 'crumb-root'))}
              >
                {rootLabel}
              </button>
            )}
          </li>
          {crumbs.map((c, i) => (
            <li key={c.id}>
              <ChevronRight size={18} />
              {i === crumbs.length - 1 ? (
                <span aria-current="page">{c.name}</span>
              ) : (
                <button
                  type="button"
                  className={dropTarget === `crumb-${c.id}` ? 'drop-target' : undefined}
                  onClick={() => go({ folder: c.id })}
                  {...crumbDrop(c.id, `crumb-${c.id}`)}
                >
                  {c.name}
                </button>
              )}
            </li>
          ))}
        </ol>
        <span className="grow" />
        {/* Who else has this folder open (CLOUD-50). */}
        <PresenceAvatars
          topic={
            mode === 'files' && spaceId && !gone ? `files:${spaceId}:${folderId ?? 'root'}` : null
          }
        />
        {/* The space's wiki (CLOUD-65). */}
        {mode === 'files' && space && (
          <Link
            href={`/pages?space=${space.id}`}
            className="icon-btn"
            aria-label={`Pages in ${space.name}`}
            title="Pages"
          >
            <BookOpen size={18} />
          </Link>
        )}
        {mode === 'files' && space?.kind === 'team' && (
          <Link
            href={`/spaces/${space.id}`}
            className="icon-btn"
            aria-label={`Settings for ${space.name}`}
            title="Space settings and members"
          >
            <Settings size={18} />
          </Link>
        )}
        {editable && (
          <DropdownMenuButton
            trigger={
              <button type="button" className="button">
                <Plus size={17} /> New
              </button>
            }
            entries={[
              {
                label: 'Upload files',
                icon: <Upload size={16} />,
                onSelect: () => fileInput.current?.click(),
              },
              {
                label: 'New folder',
                icon: <FolderPlus size={16} />,
                onSelect: () => setDialog({ kind: 'new-folder' }),
              },
              // Documents (CLOUD-29), when an office server is connected.
              ...(office?.enabled
                ? ([
                    'separator',
                    {
                      label: 'Document',
                      icon: <FileText size={16} />,
                      onSelect: () => void createDocument({ kind: 'document' }),
                    },
                    {
                      label: 'Spreadsheet',
                      icon: <Sheet size={16} />,
                      onSelect: () => void createDocument({ kind: 'spreadsheet' }),
                    },
                    {
                      label: 'Presentation',
                      icon: <Presentation size={16} />,
                      onSelect: () => void createDocument({ kind: 'presentation' }),
                    },
                    {
                      label: 'From template…',
                      icon: <LayoutTemplate size={16} />,
                      onSelect: () => setDialog({ kind: 'template' }),
                    },
                  ] as const)
                : []),
            ]}
          />
        )}
      </div>

      {selected.size > 0 ? (
        <div className="selection-bar" role="toolbar" aria-label="Selection">
          <button
            type="button"
            className="icon-btn"
            aria-label="Clear selection"
            onClick={() => setSelected(new Set())}
          >
            <X size={18} />
          </button>
          <span className="grow">{selected.size} selected</span>
          {mode === 'trash' ? (
            <>
              <button
                type="button"
                className="button ghost"
                onClick={() => void restore(selectedNodes)}
              >
                <RotateCcw size={16} /> Restore
              </button>
              {space?.role === 'owner' && (
                <button
                  type="button"
                  className="button ghost"
                  onClick={() => setDialog({ kind: 'delete', nodes: selectedNodes })}
                >
                  <Trash2 size={16} /> Delete forever
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                className="button ghost"
                onClick={() => download(selectedNodes)}
              >
                <Download size={16} /> Download
              </button>
              {canAddToPhotos(selectedNodes) && (
                <button
                  type="button"
                  className="button ghost"
                  onClick={() => setDialog({ kind: 'photos', nodes: selectedNodes })}
                >
                  <Images size={16} /> Add to Photos
                </button>
              )}
              {selectedNodes.length === 1 && (editable || viaShare) && (
                <button
                  type="button"
                  className="button ghost"
                  onClick={() => setDialog({ kind: 'share', node: selectedNodes[0]! })}
                >
                  <Share2 size={16} /> Share
                </button>
              )}
              {editable && (
                <button
                  type="button"
                  className="button ghost"
                  onClick={() => setDialog({ kind: 'move', nodes: selectedNodes })}
                >
                  <FolderInput size={16} /> Move
                </button>
              )}
              {(editable || viaShare) && (
                <button
                  type="button"
                  className="button ghost"
                  onClick={() => void trash(selectedNodes)}
                >
                  <Trash2 size={16} /> Trash
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="header-row">
          <div className="search">
            <Search size={16} />
            <label htmlFor="filter" className="sr-only">
              Filter this folder
            </label>
            <input
              id="filter"
              type="search"
              placeholder={
                mode === 'files'
                  ? 'Filter this folder'
                  : mode === 'trash'
                    ? 'Filter trash'
                    : 'Filter'
              }
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          <span className="grow" />
          <DropdownMenuButton
            trigger={
              <button type="button" className="button ghost" aria-label="Sort">
                <ArrowUpDown size={16} />{' '}
                {sort.key === 'name' ? 'Name' : sort.key === 'modified' ? 'Modified' : 'Size'}
              </button>
            }
            entries={(['name', 'modified', 'size'] as SortKey[]).map((key) => ({
              label: `${key === 'name' ? 'Name' : key === 'modified' ? 'Last modified' : 'Size'}${sort.key === key ? (sort.dir === 'asc' ? ' ↑' : ' ↓') : ''}`,
              onSelect: () =>
                setSort((s) =>
                  s.key === key
                    ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' }
                    : { key, dir: key === 'name' ? 'asc' : 'desc' },
                ),
            }))}
          />
          <button
            type="button"
            className="icon-btn"
            aria-label="Grid view"
            aria-pressed={layout === 'grid'}
            onClick={() => chooseLayout('grid')}
          >
            <LayoutGrid size={18} />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="List view"
            aria-pressed={layout === 'list'}
            onClick={() => chooseLayout('list')}
          >
            <ListIcon size={18} />
          </button>
        </div>
      )}
    </div>
  );

  const empty =
    mode === 'shared'
      ? {
          title: 'Nothing shared with you yet',
          body: 'Files and folders people share with you will appear here.',
        }
      : mode === 'recent'
        ? {
            title: 'No documents yet',
            body: 'Documents, spreadsheets and presentations you can open, newest first. Create one with New.',
          }
        : mode === 'trash'
          ? {
              title: 'Trash is empty',
              body: 'Items you delete stay here for 30 days before they’re removed for good.',
            }
          : filter
            ? { title: 'No matches', body: `Nothing in this folder matches “${filter}”.` }
            : {
                title: 'This folder is empty',
                body: editable
                  ? 'Drop files here, or use New to upload or create a folder.'
                  : 'There’s nothing here yet.',
              };

  return (
    <div
      className="explorer"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onClick={() => setSelected(new Set())}
      onDragEnter={(e) => {
        if (isExternal(e) && editable) {
          dragDepth.current++;
          setExternalDrag(true);
        }
      }}
      onDragLeave={(e) => {
        if (isExternal(e) && --dragDepth.current <= 0) {
          dragDepth.current = 0;
          setExternalDrag(false);
        }
      }}
      onDragOver={(e) => {
        if (isExternal(e) && editable) e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragDepth.current = 0;
        setExternalDrag(false);
        if (isExternal(e) && e.dataTransfer.files.length)
          uploadFiles([...e.dataTransfer.files], folderId);
      }}
    >
      {header}

      {gone ? (
        <div className="empty-state" role="status">
          <FolderOpen size={56} strokeWidth={1.2} />
          <h2>This folder is no longer available</h2>
          <p style={{ margin: 0 }}>
            It was moved to the trash, deleted, or is no longer shared with you.
          </p>
          <button
            type="button"
            className="button"
            style={{ marginTop: 12 }}
            onClick={() => go({ folder: null, view: null, space: null })}
          >
            Go to My files
          </button>
        </div>
      ) : items === null ? (
        <p className="empty-state">Loading…</p>
      ) : visible.length === 0 ? (
        <div className="empty-state">
          {mode === 'trash' ? (
            <Trash2 size={56} strokeWidth={1.2} />
          ) : (
            <FolderOpen size={56} strokeWidth={1.2} />
          )}
          <h2>{empty.title}</h2>
          <p style={{ margin: 0 }}>{empty.body}</p>
          {editable && !filter && (
            <button
              type="button"
              className="button"
              style={{ marginTop: 12 }}
              onClick={(e) => (e.stopPropagation(), fileInput.current?.click())}
            >
              <Upload size={16} /> Upload files
            </button>
          )}
        </div>
      ) : layout === 'grid' ? (
        <Grid items={visible} h={handlers} />
      ) : (
        <List
          items={visible}
          h={handlers}
          sort={sort}
          onSort={(key) =>
            setSort((s) =>
              s.key === key
                ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' }
                : { key, dir: key === 'name' ? 'asc' : 'desc' },
            )
          }
        />
      )}

      {externalDrag && (
        <div className="drop-overlay">Drop to upload to {crumbs.at(-1)?.name ?? rootLabel}</div>
      )}

      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) uploadFiles([...e.target.files], folderId);
          e.target.value = '';
        }}
      />

      <NameDialog
        open={dialog.kind === 'new-folder'}
        title="New folder"
        initial="Untitled folder"
        submitLabel="Create"
        onClose={() => setDialog({ kind: 'none' })}
        onSubmit={async (name) => {
          await api('/files/folders', { body: { spaceId, parentId: folderId, name } });
          await load();
        }}
      />
      <NameDialog
        open={dialog.kind === 'rename'}
        title="Rename"
        initial={dialog.kind === 'rename' ? dialog.node.name : ''}
        submitLabel="Rename"
        onClose={() => setDialog({ kind: 'none' })}
        onSubmit={async (name) => {
          if (dialog.kind !== 'rename' || name === dialog.node.name) return;
          await api(`/files/${dialog.node.id}`, { method: 'PATCH', body: { name } });
          await load();
        }}
      />
      {dialog.kind === 'move' && (
        <MoveDialog
          open
          spaceId={spaceId}
          rootLabel={rootLabel}
          items={dialog.nodes}
          onClose={() => setDialog({ kind: 'none' })}
          onMove={(target) => move(dialog.nodes, target)}
        />
      )}
      {dialog.kind === 'template' && spaceId && (
        <TemplateDialog
          spaceId={spaceId}
          onClose={() => setDialog({ kind: 'none' })}
          onPick={(templateId, name) => {
            setDialog({ kind: 'none' });
            void createDocument({ templateId, ...(name && { name }) });
          }}
        />
      )}
      {dialog.kind === 'photos' && (
        <AddToPhotosDialog
          nodes={dialog.nodes}
          spaces={spaces}
          onClose={() => setDialog({ kind: 'none' })}
        />
      )}
      {dialog.kind === 'share' && (
        <ShareDialog node={dialog.node} onClose={() => setDialog({ kind: 'none' })} />
      )}
      {details && (
        <aside
          className="details-panel"
          aria-label={`Details of ${details.name}`}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setDetails(null);
              loadCounts();
            }
          }}
        >
          <div className="details-head">
            <FileIcon kind={fileKind(details)} size={36} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <h2>{details.name}</h2>
              <p>
                {details.kind === 'file' ? `${formatSize(details.size)} · ` : ''}
                Modified {formatDate(details.modifiedAt)}
              </p>
            </div>
            <button
              type="button"
              className="icon-btn"
              aria-label="Close details"
              onClick={() => {
                setDetails(null);
                loadCounts();
              }}
            >
              <X size={18} />
            </button>
          </div>
          <div className="details-tabs" role="tablist" aria-label="Details">
            {[
              { key: 'comments', label: 'Comments' },
              { key: 'activity', label: 'Activity' },
              ...contributions
                .filter((c) => c.kind === 'sidebarPanel' && appliesTo(c, [details]))
                .map((c) => ({ key: panelKey(c), label: c.title })),
            ].map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={detailsTab === tab.key}
                onClick={() => setDetailsTab(tab.key)}
              >
                {tab.label}
              </button>
            ))}
          </div>
          {detailsTab.startsWith('ext:') ? (
            (() => {
              const c = contributions.find((x) => panelKey(x) === detailsTab);
              return c && appliesTo(c, [details]) ? (
                <ExtensionFrame
                  key={`${details.id}:${detailsTab}`}
                  className="panel"
                  contribution={c}
                  items={[details]}
                  onRefresh={() => void load()}
                />
              ) : (
                <p className="meta details-scroll">This panel isn’t available for this item.</p>
              );
            })()
          ) : detailsTab === 'comments' ? (
            <CommentsThread
              key={details.id}
              type="files.node"
              id={details.id}
              autoFocus
              onError={(m) => toast.show(m, { tone: 'error' })}
            />
          ) : (
            <div className="details-scroll" role="tabpanel">
              <ActivityList
                key={details.id}
                nodeId={details.id}
                compact
                topics={[`activity:${details.spaceId}`]}
              />
            </div>
          )}
        </aside>
      )}
      {extensionRun?.c.kind === 'fileHandler' && (
        <ExtensionView
          contribution={extensionRun.c}
          items={extensionRun.nodes}
          onClose={() => setExtensionRun(null)}
          onRefresh={() => void load()}
        />
      )}
      {extensionRun?.c.kind === 'itemAction' && (
        <Dialog
          open
          wide
          title={`${extensionRun.c.title} · ${extensionRun.c.extensionName}`}
          onOpenChange={(o) => !o && setExtensionRun(null)}
        >
          <ExtensionFrame
            className="dialog-frame"
            contribution={extensionRun.c}
            items={extensionRun.nodes}
            onClose={() => setExtensionRun(null)}
            onRefresh={() => void load()}
          />
        </Dialog>
      )}
      {dialog.kind === 'versions' && (
        <VersionsDialog
          node={dialog.node}
          canRestore={editable || viaShare}
          onClose={() => setDialog({ kind: 'none' })}
          onRestored={() => void load()}
        />
      )}
      <ConfirmDialog
        open={dialog.kind === 'delete'}
        title={
          dialog.kind === 'delete' && dialog.nodes.length === 1
            ? `Delete “${dialog.nodes[0]!.name}” forever?`
            : `Delete ${dialog.kind === 'delete' ? dialog.nodes.length : 0} items forever?`
        }
        body="This can’t be undone. Everything inside folders is deleted too."
        confirmLabel="Delete forever"
        onClose={() => setDialog({ kind: 'none' })}
        onConfirm={() => dialog.kind === 'delete' && void deleteForever(dialog.nodes)}
      />

      {viewerIndex !== null && viewable[viewerIndex] && (
        <Viewer
          items={viewable}
          index={viewerIndex}
          onIndex={setViewerIndex}
          onClose={() => setViewerIndex(null)}
          onVersions={(node) => {
            setViewerIndex(null);
            setDialog({ kind: 'versions', node });
          }}
        />
      )}

      {editing && (
        <OfficeEditor
          name={editing.name}
          downloadUrl={`/api/v1/files/${editing.id}/content`}
          openSession={() =>
            api('/office/sessions', {
              body: { nodeId: editing.id, lang: navigator.language },
            })
          }
          onClose={() => {
            setEditing(null);
            void load();
          }}
        />
      )}

      <div className="tray-stack">
        <ExtractPanel
          jobs={extracts.jobs}
          onCancel={extracts.cancel}
          onClear={extracts.clear}
          onOpen={(j) => go({ view: null, space: j.spaceId, folder: j.targetId })}
        />
        <UploadPanel uploads={uploads} onClear={() => setUploads([])} />
      </div>
    </div>
  );
}
