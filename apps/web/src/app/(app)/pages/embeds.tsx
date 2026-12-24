'use client';

import {
  mergeAttributes,
  Node,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type ReactNodeViewProps,
} from '@tiptap/react';
import { ChevronRight, FolderClosed, Images, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { FileIcon } from '../../../components/file-icon';
import { api } from '../../../lib/api';
import { formatSize } from '../files/format';
import { fileKind, hasThumbnail, thumbnailUrl, type FileNode } from '../files/types';
import { thumbSrc, type MediaAsset } from '../photos/types';

/**
 * Things from the space shown on a page (CLOUD-65): a file, a folder's
 * contents, or an album. Each is loaded as the reader, so someone who can't
 * see the item sees "not available" instead of it.
 */

function useLoad<T>(path: string | null) {
  const [state, setState] = useState<{ data: T | null; missing: boolean }>({
    data: null,
    missing: false,
  });
  useEffect(() => {
    if (!path) return;
    let live = true;
    api<T>(path).then(
      (data) => live && setState({ data, missing: false }),
      () => live && setState({ data: null, missing: true }),
    );
    return () => {
      live = false;
    };
  }, [path]);
  return state;
}

function Frame({
  props,
  children,
  label,
}: {
  props: ReactNodeViewProps;
  children: React.ReactNode;
  label: string;
}) {
  const editable = props.editor.isEditable;
  return (
    <NodeViewWrapper
      className={`page-embed${props.selected ? ' selected' : ''}`}
      data-drag-handle=""
      aria-label={label}
    >
      {children}
      {editable && (
        <button
          type="button"
          className="icon-btn small page-embed-remove"
          aria-label={`Remove ${label}`}
          title="Remove from page"
          onClick={() => props.deleteNode()}
        >
          <Trash2 size={15} />
        </button>
      )}
    </NodeViewWrapper>
  );
}

const Missing = ({ what }: { what: string }) => (
  <div className="page-embed-missing">
    {what} isn’t available (moved to the trash, or not shared with you).
  </div>
);

function FileView(props: ReactNodeViewProps) {
  const id = String(props.node.attrs.id);
  const { data, missing } = useLoad<{ node: FileNode }>(`/files/${id}`);
  const node = data?.node;
  const label = String(node?.name ?? props.node.attrs.name ?? 'File');
  return (
    <Frame props={props} label={label}>
      {missing || node?.trashedAt ? (
        <Missing what={`“${label}”`} />
      ) : (
        <Link href={`/files?open=${id}`} className="page-embed-file">
          {node && hasThumbnail(node) ? (
            <img src={thumbnailUrl(node)} alt="" className="page-embed-thumb" />
          ) : (
            <span className="page-embed-icon">
              {node ? <FileIcon kind={fileKind(node)} size={28} /> : null}
            </span>
          )}
          <span className="page-embed-text">
            <strong>{label}</strong>
            <span className="muted">
              {node?.size != null ? formatSize(node.size) : ''}
              {node ? ` · ${new Date(node.modifiedAt).toLocaleDateString()}` : ''}
            </span>
          </span>
        </Link>
      )}
    </Frame>
  );
}

function FolderView(props: ReactNodeViewProps) {
  const spaceId = String(props.node.attrs.spaceId);
  const folderId = (props.node.attrs.id as string | null) ?? null;
  const name = String(props.node.attrs.name ?? 'Folder');
  const { data, missing } = useLoad<FileNode[]>(
    `/files?spaceId=${spaceId}${folderId ? `&parentId=${folderId}` : ''}`,
  );
  const href = `/files?space=${spaceId}${folderId ? `&folder=${folderId}` : ''}`;
  const items = (data ?? []).slice(0, 8);
  return (
    <Frame props={props} label={`Folder ${name}`}>
      {missing ? (
        <Missing what={`The folder “${name}”`} />
      ) : (
        <div className="page-embed-folder">
          <Link href={href} className="page-embed-folder-head">
            <FolderClosed size={18} /> <strong>{name}</strong>
            <span className="muted">
              {data ? `${data.length} item${data.length === 1 ? '' : 's'}` : ''}
            </span>
            <ChevronRight size={16} />
          </Link>
          {items.length > 0 && (
            <ul>
              {items.map((n) => (
                <li key={n.id}>
                  <Link
                    href={
                      n.kind === 'folder'
                        ? `/files?space=${spaceId}&folder=${n.id}`
                        : `/files?open=${n.id}`
                    }
                  >
                    <FileIcon kind={fileKind(n)} size={16} /> {n.name}
                  </Link>
                </li>
              ))}
              {(data?.length ?? 0) > items.length && (
                <li className="muted">
                  <Link href={href}>and {data!.length - items.length} more…</Link>
                </li>
              )}
            </ul>
          )}
        </div>
      )}
    </Frame>
  );
}

function AlbumView(props: ReactNodeViewProps) {
  const id = String(props.node.attrs.id);
  const { data, missing } = useLoad<{ title: string; items: MediaAsset[] }>(`/media/albums/${id}`);
  const title = data?.title ?? String(props.node.attrs.title ?? 'Album');
  const shown = (data?.items ?? []).slice(0, 6);
  return (
    <Frame props={props} label={`Album ${title}`}>
      {missing ? (
        <Missing what={`The album “${title}”`} />
      ) : (
        <Link href={`/photos/albums/${id}`} className="page-embed-album">
          <span className="page-embed-folder-head">
            <Images size={18} /> <strong>{title}</strong>
            <span className="muted">
              {data ? `${data.items.length} item${data.items.length === 1 ? '' : 's'}` : ''}
            </span>
            <ChevronRight size={16} />
          </span>
          {shown.length > 0 && (
            <span className="page-embed-album-grid">
              {shown.map((a) => {
                const src = thumbSrc(a);

                return src ? <img key={a.id} src={src} alt="" /> : <span key={a.id} />;
              })}
            </span>
          )}
        </Link>
      )}
    </Frame>
  );
}

const atom = {
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,
} as const;

export const FileEmbed = Node.create({
  name: 'keepboxFile',
  ...atom,
  addAttributes: () => ({ id: { default: null }, name: { default: null } }),
  parseHTML: () => [{ tag: 'div[data-keepbox-file]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes({ 'data-keepbox-file': '' }, HTMLAttributes),
    [
      'a',
      { href: `/files?open=${String(HTMLAttributes.id)}` },
      String(HTMLAttributes.name ?? 'File'),
    ],
  ],
  addNodeView: () => ReactNodeViewRenderer(FileView),
});

export const FolderEmbed = Node.create({
  name: 'keepboxFolder',
  ...atom,
  addAttributes: () => ({
    id: { default: null },
    spaceId: { default: null },
    name: { default: null },
  }),
  parseHTML: () => [{ tag: 'div[data-keepbox-folder]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes({ 'data-keepbox-folder': '' }, HTMLAttributes),
    [
      'a',
      {
        href: `/files?space=${String(HTMLAttributes.spaceId)}${HTMLAttributes.id ? `&folder=${String(HTMLAttributes.id)}` : ''}`,
      },
      `📁 ${String(HTMLAttributes.name ?? 'Folder')}`,
    ],
  ],
  addNodeView: () => ReactNodeViewRenderer(FolderView),
});

export const AlbumEmbed = Node.create({
  name: 'keepboxAlbum',
  ...atom,
  addAttributes: () => ({ id: { default: null }, title: { default: null } }),
  parseHTML: () => [{ tag: 'div[data-keepbox-album]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes({ 'data-keepbox-album': '' }, HTMLAttributes),
    [
      'a',
      { href: `/photos/albums/${String(HTMLAttributes.id)}` },
      `🖼 ${String(HTMLAttributes.title ?? 'Album')}`,
    ],
  ],
  addNodeView: () => ReactNodeViewRenderer(AlbumView),
});

/** A highlighted note ("callout"), holding ordinary paragraphs. */
export const Callout = Node.create({
  name: 'callout',
  group: 'block',
  content: 'paragraph+',
  defining: true,
  parseHTML: () => [{ tag: 'div[data-callout]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes({ 'data-callout': '', class: 'callout' }, HTMLAttributes),
    0,
  ],
});
