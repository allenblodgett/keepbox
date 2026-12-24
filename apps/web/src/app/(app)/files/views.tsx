'use client';

import { ArrowDown, ArrowUp, Check, MoreHorizontal } from 'lucide-react';
import type { DragEvent, MouseEvent } from 'react';
import { FileIcon } from '../../../components/file-icon';
import { ContextMenuArea, DropdownMenuButton, type MenuEntry } from '../../../components/ui';
import { formatDate, formatSize } from './format';
import { CommentBadge } from '../../../components/comments';
import { useState } from 'react';
import { fileKind, hasThumbnail, thumbnailUrl, type FileNode } from './types';
import { FadeImg } from '../../../components/fade-img';

export type SortKey = 'name' | 'modified' | 'size';
export interface Sort {
  key: SortKey;
  dir: 'asc' | 'desc';
}

/** Everything a rendered item needs from the explorer. */
export interface ItemHandlers {
  selected: Set<string>;
  dropTarget: string | null;
  dragging: Set<string>;
  onClick: (e: MouseEvent, node: FileNode, index: number) => void;
  onOpen: (node: FileNode) => void;
  /** Checkbox: toggles one item, or with Shift selects the range from the last checked item. */
  onToggle: (node: FileNode, index: number, range: boolean) => void;
  menuFor: (node: FileNode) => MenuEntry[];
  onContextMenu: (node: FileNode, index: number) => void;
  draggable: boolean;
  onDragStart: (e: DragEvent, node: FileNode, index: number) => void;
  onDragEnd: () => void;
  onDragOverItem: (e: DragEvent, node: FileNode) => void;
  onDragLeaveItem: (node: FileNode) => void;
  onDropOnItem: (e: DragEvent, node: FileNode) => void;
  showTrashedAt?: boolean;
  /** Comment counts by item (CLOUD-47), and opening an item's comments. */
  comments?: Record<string, { total: number; unread: number }>;
  onShowComments?: (node: FileNode) => void;
}

function dragProps(node: FileNode, index: number, h: ItemHandlers) {
  return {
    draggable: h.draggable,
    onDragStart: (e: DragEvent) => h.onDragStart(e, node, index),
    onDragEnd: h.onDragEnd,
    ...(node.kind === 'folder' && {
      onDragOver: (e: DragEvent) => h.onDragOverItem(e, node),
      onDragLeave: () => h.onDragLeaveItem(node),
      onDrop: (e: DragEvent) => h.onDropOnItem(e, node),
    }),
  };
}

function classes(node: FileNode, h: ItemHandlers, base: string) {
  return [base, h.dropTarget === node.id && 'drop-target', h.dragging.has(node.id) && 'dragging']
    .filter(Boolean)
    .join(' ');
}

export function Grid({ items, h }: { items: FileNode[]; h: ItemHandlers }) {
  // Folders as compact cards, then files with thumbnails (as in Drive and Dropbox).
  // Indexes stay global so shift-click ranges work across both sections.
  const folders = items.map((n, i) => [n, i] as const).filter(([n]) => n.kind === 'folder');
  const files = items.map((n, i) => [n, i] as const).filter(([n]) => n.kind === 'file');
  return (
    <>
      {folders.length > 0 && files.length > 0 && <h2 className="grid-section">Folders</h2>}
      {folders.length > 0 && (
        <GridSection entries={folders} h={h} className="grid folders" label="Folders" />
      )}
      {folders.length > 0 && files.length > 0 && <h2 className="grid-section">Files</h2>}
      {files.length > 0 && <GridSection entries={files} h={h} className="grid" label="Files" />}
    </>
  );
}

function GridSection({
  entries,
  h,
  className,
  label,
}: {
  entries: (readonly [FileNode, number])[];
  h: ItemHandlers;
  className: string;
  label: string;
}) {
  return (
    <div
      className={className}
      role="listbox"
      aria-multiselectable="true"
      aria-label={label}
      data-selecting={h.selected.size > 0}
    >
      {entries.map(([node, index]) => {
        const kind = fileKind(node);
        const selected = h.selected.has(node.id);
        return (
          <ContextMenuArea
            key={node.id}
            entries={h.menuFor(node)}
            onOpen={() => h.onContextMenu(node, index)}
          >
            <div
              role="option"
              aria-selected={selected}
              tabIndex={-1}
              className={classes(node, h, node.kind === 'folder' ? 'tile folder' : 'tile')}
              data-node-id={node.id}
              title={node.name}
              onClick={(e) => h.onClick(e, node, index)}
              {...dragProps(node, index, h)}
            >
              <div className="thumb">
                <Thumbnail
                  node={node}
                  fallback={<FileIcon kind={kind} size={kind === 'folder' ? 26 : 52} />}
                />
              </div>
              <div className="caption">
                {node.kind === 'file' && <FileIcon kind={kind} size={16} />}
                <span className="name">{node.name}</span>
                {h.onShowComments && (
                  <CommentBadge
                    count={h.comments?.[node.id]}
                    onClick={() => h.onShowComments!(node)}
                  />
                )}
              </div>
              <button
                type="button"
                className="check"
                aria-label={selected ? `Deselect ${node.name}` : `Select ${node.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  h.onToggle(node, index, e.shiftKey);
                }}
              >
                <Check size={14} strokeWidth={3} />
              </button>
              <DropdownMenuButton
                entries={h.menuFor(node)}
                trigger={
                  <button
                    type="button"
                    className="icon-btn tile-menu"
                    aria-label={`Actions for ${node.name}`}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    <MoreHorizontal size={18} />
                  </button>
                }
              />
            </div>
          </ContextMenuArea>
        );
      })}
    </div>
  );
}

export function List({
  items,
  h,
  sort,
  onSort,
}: {
  items: FileNode[];
  h: ItemHandlers;
  sort: Sort;
  onSort: (key: SortKey) => void;
}) {
  const allSelected = items.length > 0 && items.every((n) => h.selected.has(n.id));
  const SortIcon = sort.dir === 'asc' ? ArrowUp : ArrowDown;
  const header = (key: SortKey, label: string) => (
    <button type="button" onClick={() => onSort(key)} aria-label={`Sort by ${label}`}>
      {label}
      {sort.key === key && <SortIcon size={13} />}
    </button>
  );
  return (
    <div className="list" role="listbox" aria-multiselectable="true" aria-label="Files">
      <div className="list-head">
        <input
          type="checkbox"
          className="row-check"
          aria-label="Select all"
          checked={allSelected}
          onChange={() =>
            items.forEach(
              (n, i) => (allSelected || !h.selected.has(n.id)) && h.onToggle(n, i, false),
            )
          }
        />
        <span>{header('name', 'Name')}</span>
        <span className="num hide-sm">
          {header('modified', h.showTrashedAt ? 'Trashed' : 'Modified')}
        </span>
        <span className="num hide-sm">{header('size', 'Size')}</span>
        <span />
      </div>
      {items.map((node, index) => {
        const kind = fileKind(node);
        const selected = h.selected.has(node.id);
        return (
          <ContextMenuArea
            key={node.id}
            entries={h.menuFor(node)}
            onOpen={() => h.onContextMenu(node, index)}
          >
            <div
              role="option"
              aria-selected={selected}
              tabIndex={-1}
              className={classes(node, h, 'row')}
              data-node-id={node.id}
              onClick={(e) => h.onClick(e, node, index)}
              {...dragProps(node, index, h)}
            >
              <input
                type="checkbox"
                className="row-check"
                aria-label={`Select ${node.name}`}
                checked={selected}
                onClick={(e) => {
                  e.stopPropagation();
                  h.onToggle(node, index, e.shiftKey);
                }}
                onChange={() => {}}
              />
              <div className="name-cell">
                <Thumbnail
                  node={node}
                  className="mini-thumb"
                  fallback={<FileIcon kind={kind} size={22} />}
                />
                <span title={node.name}>{node.name}</span>
                {h.onShowComments && (
                  <CommentBadge
                    count={h.comments?.[node.id]}
                    onClick={() => h.onShowComments!(node)}
                  />
                )}
              </div>
              <span className="num hide-sm">
                {formatDate(
                  h.showTrashedAt ? (node.trashedAt ?? node.modifiedAt) : node.modifiedAt,
                )}
              </span>
              <span className="num hide-sm">
                {node.kind === 'file' ? formatSize(node.size) : '—'}
              </span>
              <DropdownMenuButton
                entries={h.menuFor(node)}
                trigger={
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Actions for ${node.name}`}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    <MoreHorizontal size={18} />
                  </button>
                }
              />
            </div>
          </ContextMenuArea>
        );
      })}
    </div>
  );
}

export function sortItems(items: FileNode[], sort: Sort): FileNode[] {
  const dir = sort.dir === 'asc' ? 1 : -1;
  const by = (a: FileNode, b: FileNode) => {
    if (sort.key === 'size') return ((a.size ?? -1) - (b.size ?? -1)) * dir;
    if (sort.key === 'modified') return (Date.parse(a.modifiedAt) - Date.parse(b.modifiedAt)) * dir;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) * dir;
  };
  // Folders always come first, as in every file manager.
  return [...items].sort((a, b) => (a.kind === b.kind ? by(a, b) : a.kind === 'folder' ? -1 : 1));
}

/**
 * The server's thumbnail (photos, video frames, document pages), or the
 * file's icon when there's none (CLOUD-59).
 */
function Thumbnail({
  node,
  fallback,
  className,
}: {
  node: FileNode;
  fallback: React.ReactNode;
  className?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const key = `${node.id}:${node.currentVersionId ?? ''}`;
  if (!hasThumbnail(node) || failed === key) return <>{fallback}</>;
  return <FadeImg className={className} src={thumbnailUrl(node)} onError={() => setFailed(key)} />;
}
