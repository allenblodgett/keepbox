'use client';

import { ChevronDown, ChevronRight, House } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../components/auth-card';
import { FileIcon } from '../../../components/file-icon';
import { Dialog } from '../../../components/ui';
import { api } from '../../../lib/api';
import type { FileNode } from './types';

/** New folder / rename. Selects the name without its extension, like Finder. */
export function NameDialog({
  open,
  title,
  initial,
  submitLabel,
  onClose,
  onSubmit,
}: {
  open: boolean;
  title: string;
  initial: string;
  submitLabel: string;
  onClose: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setName(initial);
    setError(null);
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el) return;
      el.focus();
      const dot = initial.lastIndexOf('.');
      el.setSelectionRange(0, dot > 0 ? dot : initial.length);
    });
  }, [open, initial]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    onSubmit(trimmed)
      .then(onClose)
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title={title}>
      <form className="form" onSubmit={submit}>
        <ErrorAlert message={error} />
        <div className="field">
          <label htmlFor="item-name" className="sr-only">
            Name
          </label>
          <input
            id="item-name"
            ref={input}
            type="text"
            value={name}
            maxLength={255}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="dialog-footer" style={{ marginTop: 4 }}>
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button" disabled={busy || !name.trim()}>
            {submitLabel}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  onClose,
  onConfirm,
  danger = true,
}: {
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  onClose: () => void;
  onConfirm: () => void;
  /** Red, for something that can't be undone; false for an ordinary confirmation. */
  danger?: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title={title} description={body}>
      <div className="dialog-footer">
        <button type="button" className="button secondary" onClick={onClose} autoFocus>
          Cancel
        </button>
        <button
          type="button"
          className={danger ? 'button danger solid' : 'button'}
          onClick={() => {
            onConfirm();
            onClose();
          }}
        >
          {confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}

interface TreeFolder {
  id: string;
  name: string;
}

/** A lazily loaded folder tree for choosing where to move things. */
function FolderBranch({
  spaceId,
  parentId,
  excluded,
  selected,
  onSelect,
}: {
  spaceId: string;
  parentId: string | null;
  excluded: Set<string>;
  selected: string | null;
  onSelect: (id: string | null) => void;
}) {
  const [folders, setFolders] = useState<TreeFolder[] | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  useEffect(() => {
    api<FileNode[]>(`/files?spaceId=${spaceId}${parentId ? `&parentId=${parentId}` : ''}`)
      .then((items) => setFolders(items.filter((n) => n.kind === 'folder')))
      .catch(() => setFolders([]));
  }, [spaceId, parentId]);

  if (folders === null)
    return (
      <li className="meta" style={{ padding: '4px 8px' }}>
        Loading…
      </li>
    );
  return (
    <>
      {folders.map((f) => {
        const blocked = excluded.has(f.id);
        const open = expanded.has(f.id);
        return (
          <li key={f.id}>
            <button
              type="button"
              className="tree-row"
              aria-selected={selected === f.id}
              disabled={blocked}
              onClick={() => onSelect(f.id)}
              onDoubleClick={() => setExpanded((s) => new Set(s).add(f.id))}
            >
              <span
                className="twisty"
                role="presentation"
                onClick={(e) => {
                  e.stopPropagation();
                  if (blocked) return;
                  setExpanded((s) => {
                    const next = new Set(s);
                    if (next.has(f.id)) next.delete(f.id);
                    else next.add(f.id);
                    return next;
                  });
                }}
              >
                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </span>
              <FileIcon kind="folder" size={18} />
              <span>{f.name}</span>
            </button>
            {open && !blocked && (
              <ul>
                <FolderBranch
                  spaceId={spaceId}
                  parentId={f.id}
                  excluded={excluded}
                  selected={selected}
                  onSelect={onSelect}
                />
              </ul>
            )}
          </li>
        );
      })}
    </>
  );
}

export function MoveDialog({
  open,
  spaceId,
  rootLabel,
  items,
  onClose,
  onMove,
}: {
  open: boolean;
  spaceId: string;
  rootLabel: string;
  items: FileNode[];
  onClose: () => void;
  onMove: (target: string | null) => Promise<void>;
}) {
  const [target, setTarget] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const excluded = new Set(items.map((i) => i.id));
  const sameParent = items.every((i) => i.parentId === target);

  useEffect(() => {
    if (open) {
      setTarget(null);
      setError(null);
    }
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={items.length === 1 ? `Move “${items[0]!.name}”` : `Move ${items.length} items`}
      description="Choose a folder."
      wide
    >
      <ErrorAlert message={error} />
      <ul className="tree" role="tree" aria-label="Folders">
        <li>
          <button
            type="button"
            className="tree-row"
            aria-selected={target === null}
            onClick={() => setTarget(null)}
          >
            <span className="twisty">
              <House size={14} />
            </span>
            <strong>{rootLabel}</strong>
          </button>
          <ul>
            {open && (
              <FolderBranch
                spaceId={spaceId}
                parentId={null}
                excluded={excluded}
                selected={target}
                onSelect={setTarget}
              />
            )}
          </ul>
        </li>
      </ul>
      <div className="dialog-footer">
        <button type="button" className="button secondary" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="button"
          disabled={busy || sameParent}
          onClick={() => {
            setBusy(true);
            onMove(target)
              .then(onClose)
              .catch((err: Error) => setError(err.message))
              .finally(() => setBusy(false));
          }}
        >
          Move here
        </button>
      </div>
    </Dialog>
  );
}
