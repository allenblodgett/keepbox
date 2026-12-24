'use client';

import { Dialog as RDialog } from 'radix-ui';
import { ChevronLeft, ChevronRight, Download, History, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useEffect, useState } from 'react';
import { FileIcon } from '../../../components/file-icon';
import { formatSize } from './format';
import { PdfPreview } from './pdf-preview';
import { contentUrl, fileKind, previewable, type FileNode } from './types';

const TEXT_LIMIT = 512 * 1024;

function TextPreview({ node, url }: { node: FileNode; url: string }) {
  const [text, setText] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  useEffect(() => {
    setText(null);
    const ctrl = new AbortController();
    fetch(url, {
      headers: { range: `bytes=0-${TEXT_LIMIT - 1}` },
      signal: ctrl.signal,
    })
      .then(async (res) => {
        setTruncated(res.status === 206 && (node.size ?? 0) > TEXT_LIMIT);
        setText(await res.text());
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [url, node.size]);
  if (text === null) return <p className="viewer-fallback">Loading…</p>;
  return (
    <pre>
      {text}
      {truncated && '\n\n… (preview truncated; download to see the whole file)'}
    </pre>
  );
}

/**
 * Full-screen viewer. Photos are first-class: arrow keys or the side buttons
 * step through every viewable file in the folder, a click toggles actual-size
 * zoom, and the next image is preloaded.
 */
export function Viewer({
  items,
  index,
  onIndex,
  onClose,
  onVersions,
  urlFor = (n, opts) => contentUrl(n.id, opts),
}: {
  items: FileNode[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  /** Omitted on public link pages, which have no version history. */
  onVersions?: (node: FileNode) => void;
  /** Where to fetch a file's bytes (signed-in API by default; public link pages pass their own). */
  urlFor?: (node: FileNode, opts?: { inline?: boolean }) => string;
}) {
  const node = items[index]!;
  const type = previewable(node);
  const [zoomed, setZoomed] = useState(false);
  const hasPrev = index > 0;
  const hasNext = index < items.length - 1;

  useEffect(() => setZoomed(false), [node.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft' && hasPrev) onIndex(index - 1);
      if (e.key === 'ArrowRight' && hasNext) onIndex(index + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, hasPrev, hasNext, onIndex]);

  // Preload neighbouring photos so stepping through feels instant.
  useEffect(() => {
    for (const n of [items[index + 1], items[index - 1]]) {
      if (n && previewable(n) === 'image') new Image().src = urlFor(n, { inline: true });
    }
  }, [index, items, urlFor]);

  return (
    <RDialog.Root open onOpenChange={(o) => !o && onClose()}>
      <RDialog.Portal>
        <RDialog.Content className="viewer" aria-describedby={undefined}>
          <div className="viewer-bar">
            <div className="title">
              <FileIcon kind={fileKind(node)} size={20} />
              <RDialog.Title asChild>
                <span>{node.name}</span>
              </RDialog.Title>
              {items.length > 1 && (
                <span className="counter">
                  {index + 1} of {items.length}
                </span>
              )}
            </div>
            {type === 'image' && (
              <button
                type="button"
                className="icon-btn"
                aria-label={zoomed ? 'Fit to screen' : 'Actual size'}
                onClick={() => setZoomed(!zoomed)}
              >
                {zoomed ? <ZoomOut size={20} /> : <ZoomIn size={20} />}
              </button>
            )}
            {onVersions && (
              <button
                type="button"
                className="icon-btn"
                aria-label="Version history"
                onClick={() => onVersions(node)}
              >
                <History size={20} />
              </button>
            )}
            <a className="icon-btn" href={urlFor(node)} download={node.name} aria-label="Download">
              <Download size={20} />
            </a>
            <RDialog.Close className="icon-btn" aria-label="Close viewer">
              <X size={22} />
            </RDialog.Close>
          </div>

          <div className={`viewer-stage${zoomed || type === 'pdf' ? ' scroll' : ''}`}>
            {type === 'image' && (
              <img
                key={node.id}
                src={urlFor(node, { inline: true })}
                alt={node.name}
                className={zoomed ? 'zoomed' : 'zoomable'}
                onClick={() => setZoomed(!zoomed)}
              />
            )}
            {type === 'video' && (
              <video key={node.id} src={urlFor(node, { inline: true })} controls autoPlay />
            )}
            {type === 'audio' && (
              <audio key={node.id} src={urlFor(node, { inline: true })} controls autoPlay />
            )}
            {type === 'pdf' && <PdfPreview url={urlFor(node)} name={node.name} />}
            {type === 'text' && <TextPreview node={node} url={urlFor(node)} />}
            {type === null && (
              <div className="viewer-fallback">
                <FileIcon kind={fileKind(node)} size={72} />
                <div>
                  <strong>{node.name}</strong>
                  <div>No preview available · {formatSize(node.size)}</div>
                </div>
                <a className="button" href={urlFor(node)} download={node.name}>
                  <Download size={16} /> Download
                </a>
              </div>
            )}

            {hasPrev && (
              <button
                type="button"
                className="viewer-nav prev"
                aria-label="Previous"
                onClick={() => onIndex(index - 1)}
              >
                <ChevronLeft size={26} />
              </button>
            )}
            {hasNext && (
              <button
                type="button"
                className="viewer-nav next"
                aria-label="Next"
                onClick={() => onIndex(index + 1)}
              >
                <ChevronRight size={26} />
              </button>
            )}
          </div>
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}
