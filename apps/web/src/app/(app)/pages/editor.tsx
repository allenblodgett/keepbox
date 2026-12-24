'use client';

import Image from '@tiptap/extension-image';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { TableKit } from '@tiptap/extension-table';
import { Placeholder } from '@tiptap/extensions';
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  Bold,
  Code,
  FileCode2,
  Heading1,
  Heading2,
  Heading3,
  ImageIcon,
  Italic,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Paperclip,
  Quote,
  Redo2,
  Strikethrough,
  Table2,
  Undo2,
  Upload,
  StickyNote,
} from 'lucide-react';
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { DropdownMenuButton, Dialog, useToast } from '../../../components/ui';
import { api, ApiError } from '../../../lib/api';
import { contentUrl, type FileNode } from '../files/types';
import { startUpload } from '../files/uploader';
import { AlbumEmbed, Callout, FileEmbed, FolderEmbed } from './embeds';
import { InsertDialog, type Picked } from './insert-dialog';
import type { Page, PageDoc } from './types';

export type SaveState = 'saved' | 'unsaved' | 'saving' | 'error' | 'conflict';

export interface PageEditorHandle {
  /** Saves now (if there's anything unsaved). */
  flush: () => Promise<void>;
  html: () => string;
  json: () => PageDoc;
}

/** The editor's building blocks; also used read-only for old versions. */
export function pageExtensions(placeholder: string | null) {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      link: {
        openOnClick: false,
        autolink: true,
        defaultProtocol: 'https',
        protocols: ['mailto', 'tel'],
        HTMLAttributes: { rel: 'noopener noreferrer', target: null },
      },
    }),
    TableKit.configure({ table: { resizable: false } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Image.configure({ inline: false }),
    Callout,
    FileEmbed,
    FolderEmbed,
    AlbumEmbed,
    ...(placeholder ? [Placeholder.configure({ placeholder })] : []),
  ];
}

const SAVE_AFTER_MS = 1000;
const IMAGES_FOLDER = 'Page images';

/** The folder pictures added to pages go in (made when first needed). */
async function imagesFolder(spaceId: string): Promise<string> {
  const top = await api<FileNode[]>(`/files?spaceId=${spaceId}`);
  const found = top.find((n) => n.kind === 'folder' && n.name === IMAGES_FOLDER && !n.trashedAt);
  if (found) return found.id;
  const made = await api<{ id: string }>('/files/folders', {
    body: { spaceId, name: IMAGES_FOLDER },
  });
  return made.id;
}

/** Uploads a picture into the space and gives its address for the page. */
async function uploadImage(spaceId: string, file: File): Promise<{ src: string; alt: string }> {
  const folder = await imagesFolder(spaceId);
  // Pasted pictures are all called "image.png": give each its own name.
  const stamp = new Date().toISOString().replace(/[:T]/g, '.').slice(0, 19);
  const ext = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.')) : '.png';
  const base =
    file.name && file.name !== 'image.png' ? file.name.replace(/\.[^.]+$/, '') : 'Pasted image';
  const named = new File([file], `${base} ${stamp}${ext}`, { type: file.type });
  const result = await startUpload(spaceId, folder, named, () => {}).done;
  const node = (result as { node?: { id: string } } | undefined)?.node;
  if (!node) throw new Error('The picture didn’t upload');
  return { src: contentUrl(node.id, { inline: true }), alt: base };
}

export function PageEditor({
  page,
  spaceName,
  ref,
  onStatus,
  onSaved,
}: {
  page: Page;
  spaceName: string;
  ref?: Ref<PageEditorHandle>;
  onStatus: (state: SaveState) => void;
  onSaved: (page: Page) => void;
}) {
  const toast = useToast();
  const editable = page.canEdit;
  const revision = useRef(page.revision);
  const dirty = useRef(false);
  const saving = useRef<Promise<void> | null>(null);
  const again = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [state, setState] = useState<SaveState>('saved');
  const editorRef = useRef<Editor | null>(null);
  const [inserting, setInserting] = useState<'any' | 'image' | null>(null);
  const [linking, setLinking] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const conflicted = useRef(false);
  const report = useCallback(
    (s: SaveState) => {
      conflicted.current = s === 'conflict';
      setState(s);
      onStatus(s);
    },
    [onStatus],
  );

  const save = useCallback(async (): Promise<void> => {
    const editor = editorRef.current;
    if (!editor || !dirty.current || conflicted.current) return;
    if (saving.current) {
      again.current = true;
      return saving.current;
    }
    clearTimeout(timer.current);
    dirty.current = false;
    report('saving');
    const run = (async () => {
      try {
        const saved = await api<Page>(`/pages/${page.id}`, {
          method: 'PATCH',
          body: { baseRevision: revision.current, content: editor.getJSON() },
        });
        revision.current = saved.revision;
        onSaved(saved);
        report(dirty.current ? 'unsaved' : 'saved');
      } catch (err) {
        dirty.current = true;
        if (err instanceof ApiError && err.status === 409) {
          report('conflict');
          return;
        }
        report('error');
        clearTimeout(timer.current);
        timer.current = setTimeout(() => void save(), 5000);
      } finally {
        saving.current = null;
      }
      if (again.current) {
        again.current = false;
        await save();
      }
    })();
    saving.current = run;
    return run;
  }, [page.id, onSaved, report]);

  const addImages = useCallback(
    async (files: File[], at?: number) => {
      const editor = editorRef.current;
      if (!editor) return;
      for (const file of files.filter((f) => f.type.startsWith('image/'))) {
        try {
          const img = await uploadImage(page.spaceId, file);
          const chain = editor.chain().focus();
          (at !== undefined
            ? chain.insertContentAt(at, { type: 'image', attrs: img })
            : chain.setImage(img)
          ).run();
        } catch (err) {
          toast.show((err as Error).message, { tone: 'error' });
        }
      }
    },
    [page.spaceId, toast],
  );

  const saveRef = useRef<() => Promise<void>>(async () => {});
  const reportRef = useRef<(s: SaveState) => void>(() => {});
  const editor = useEditor({
    immediatelyRender: false,
    editable,
    extensions: pageExtensions(
      editable
        ? 'Write something, or use the toolbar to add headings, lists, tables and files…'
        : null,
    ),
    content: page.content,
    editorProps: {
      attributes: { class: 'page-content', 'aria-label': 'Page content' },
      handlePaste: (_view, event) => {
        const files = [...(event.clipboardData?.files ?? [])];
        if (!editable || !files.some((f) => f.type.startsWith('image/'))) return false;
        void addImages(files);
        return true;
      },
      handleDrop: (view, event) => {
        const files = [...(event.dataTransfer?.files ?? [])];
        if (!editable || !files.some((f) => f.type.startsWith('image/'))) return false;
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        void addImages(files, pos);
        return true;
      },
    },
    onUpdate: ({ editor: e }) => {
      // Only someone's typing counts as an edit (not loading content, or a read-only view).
      if (!e.isEditable) return;
      dirty.current = true;
      // After a conflict, nothing saves until the newest version is loaded.
      if (conflicted.current) return;
      reportRef.current('unsaved');
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void saveRef.current(), SAVE_AFTER_MS);
    },
  });
  editorRef.current = editor;
  saveRef.current = save;
  reportRef.current = report;

  // Someone else saved (live update): take their version if nothing here is unsaved.
  useEffect(() => {
    if (!editor || page.revision <= revision.current) return;
    // Probably our own save, announced before its answer arrived: the answer settles it.
    if (saving.current) return;
    if (dirty.current) {
      report('conflict');
      return;
    }
    editor.commands.setContent(page.content, { emitUpdate: false });
    revision.current = page.revision;
  }, [editor, page.revision, page.content, report]);

  useEffect(() => {
    // Without an update event: switching modes isn't an edit.
    editor?.setEditable(editable, false);
  }, [editor, editable]);

  // Unsaved work: save on leaving, and warn if that can't finish.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty.current || saving.current) {
        void save();
        e.preventDefault();
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
      clearTimeout(timer.current);
      void save();
    };
  }, [save]);

  useImperativeHandle(
    ref,
    () => ({
      flush: save,
      html: () => editorRef.current?.getHTML() ?? '',
      json: () => (editorRef.current?.getJSON() as PageDoc) ?? page.content,
    }),
    [save, page.content],
  );

  const insertPicked = (p: Picked) => {
    if (!editor) return;
    const chain = editor.chain().focus();
    switch (p.kind) {
      case 'image':
        chain.setImage({ src: contentUrl(p.node.id, { inline: true }), alt: p.node.name }).run();
        break;
      case 'file':
        chain
          .insertContent({ type: 'keepboxFile', attrs: { id: p.node.id, name: p.node.name } })
          .run();
        break;
      case 'folder':
        chain
          .insertContent({
            type: 'keepboxFolder',
            attrs: { id: p.id, spaceId: p.spaceId, name: p.name },
          })
          .run();
        break;
      case 'album':
        chain.insertContent({ type: 'keepboxAlbum', attrs: { id: p.id, title: p.title } }).run();
        break;
    }
  };

  /** Reloads the newest version, dropping what's unsaved here (after a conflict). */
  const reload = async () => {
    const fresh = await api<Page>(`/pages/${page.id}`);
    dirty.current = false;
    editor?.commands.setContent(fresh.content, { emitUpdate: false });
    revision.current = fresh.revision;
    onSaved(fresh);
    report('saved');
  };

  return (
    <div className="page-editor">
      {state === 'conflict' && (
        <div className="page-banner" role="alert">
          <span>
            Someone else saved this page while you were editing. Your latest changes aren’t saved.
          </span>
          <button
            type="button"
            className="button secondary"
            onClick={() => {
              void navigator.clipboard.writeText(editor?.getText() ?? '').then(
                () => toast.show('Your text is copied: paste it back after reloading'),
                () => toast.show('Couldn’t copy', { tone: 'error' }),
              );
            }}
          >
            Copy my text
          </button>
          <button type="button" className="button" onClick={() => void reload()}>
            Load their version
          </button>
        </div>
      )}
      {editable && editor && (
        <Toolbar
          editor={editor}
          onLink={() => {
            const href: unknown = editor.getAttributes('link').href;
            setLinking(typeof href === 'string' ? href : '');
          }}
          onImageUpload={() => fileInput.current?.click()}
          onImageFromSpace={() => setInserting('image')}
          onInsert={() => setInserting('any')}
        />
      )}
      <EditorContent editor={editor} />
      <input
        ref={fileInput}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          void addImages([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
      <InsertDialog
        open={inserting !== null}
        onOpenChange={(o) => !o && setInserting(null)}
        spaceId={page.spaceId}
        spaceName={spaceName}
        want={inserting ?? 'any'}
        onPick={insertPicked}
      />
      <LinkDialog
        value={linking}
        onClose={() => setLinking(null)}
        onSet={(href) => {
          const chain = editor?.chain().focus().extendMarkRange('link');
          if (!chain) return;
          if (href) chain.setLink({ href }).run();
          else chain.unsetLink().run();
          setLinking(null);
        }}
      />
    </div>
  );
}

function Toolbar({
  editor,
  onLink,
  onImageUpload,
  onImageFromSpace,
  onInsert,
}: {
  editor: Editor;
  onLink: () => void;
  onImageUpload: () => void;
  onImageFromSpace: () => void;
  onInsert: () => void;
}) {
  const on = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      strike: e.isActive('strike'),
      code: e.isActive('code'),
      h1: e.isActive('heading', { level: 1 }),
      h2: e.isActive('heading', { level: 2 }),
      h3: e.isActive('heading', { level: 3 }),
      bullet: e.isActive('bulletList'),
      ordered: e.isActive('orderedList'),
      task: e.isActive('taskList'),
      quote: e.isActive('blockquote'),
      callout: e.isActive('callout'),
      codeBlock: e.isActive('codeBlock'),
      link: e.isActive('link'),
      table: e.isActive('table'),
      undo: e.can().undo(),
      redo: e.can().redo(),
    }),
  });
  const c = () => editor.chain().focus();
  const btn = (
    label: string,
    icon: React.ReactNode,
    active: boolean,
    run: () => void,
    disabled = false,
  ) => (
    <button
      type="button"
      className="icon-btn small"
      aria-label={label}
      title={label}
      aria-pressed={active}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={run}
    >
      {icon}
    </button>
  );
  return (
    <div className="page-toolbar" role="toolbar" aria-label="Formatting">
      {btn('Undo', <Undo2 size={16} />, false, () => c().undo().run(), !on.undo)}
      {btn('Redo', <Redo2 size={16} />, false, () => c().redo().run(), !on.redo)}
      <span className="sep" />
      {btn('Heading', <Heading1 size={16} />, on.h1, () => c().toggleHeading({ level: 1 }).run())}
      {btn('Subheading', <Heading2 size={16} />, on.h2, () =>
        c().toggleHeading({ level: 2 }).run(),
      )}
      {btn('Small heading', <Heading3 size={16} />, on.h3, () =>
        c().toggleHeading({ level: 3 }).run(),
      )}
      <span className="sep" />
      {btn('Bold', <Bold size={16} />, on.bold, () => c().toggleBold().run())}
      {btn('Italic', <Italic size={16} />, on.italic, () => c().toggleItalic().run())}
      {btn('Strikethrough', <Strikethrough size={16} />, on.strike, () => c().toggleStrike().run())}
      {btn('Code', <Code size={16} />, on.code, () => c().toggleCode().run())}
      {btn('Link', <Link2 size={16} />, on.link, onLink)}
      <span className="sep" />
      {btn('Bulleted list', <List size={16} />, on.bullet, () => c().toggleBulletList().run())}
      {btn('Numbered list', <ListOrdered size={16} />, on.ordered, () =>
        c().toggleOrderedList().run(),
      )}
      {btn('Checklist', <ListChecks size={16} />, on.task, () => c().toggleTaskList().run())}
      {btn('Quote', <Quote size={16} />, on.quote, () => c().toggleBlockquote().run())}
      {btn('Callout', <StickyNote size={16} />, on.callout, () => c().toggleWrap('callout').run())}
      {btn('Code block', <FileCode2 size={16} />, on.codeBlock, () => c().toggleCodeBlock().run())}
      {btn('Divider', <Minus size={16} />, false, () => c().setHorizontalRule().run())}
      <span className="sep" />
      {on.table ? (
        <DropdownMenuButton
          align="start"
          trigger={
            <button
              type="button"
              className="icon-btn small"
              aria-label="Table"
              title="Table"
              aria-pressed
            >
              <Table2 size={16} />
            </button>
          }
          entries={[
            { label: 'Add row below', onSelect: () => c().addRowAfter().run() },
            { label: 'Add column right', onSelect: () => c().addColumnAfter().run() },
            { label: 'Delete row', onSelect: () => c().deleteRow().run() },
            { label: 'Delete column', onSelect: () => c().deleteColumn().run() },
            { label: 'Header row on/off', onSelect: () => c().toggleHeaderRow().run() },
            'separator',
            { label: 'Delete table', danger: true, onSelect: () => c().deleteTable().run() },
          ]}
        />
      ) : (
        btn('Table', <Table2 size={16} />, false, () =>
          c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
        )
      )}
      <DropdownMenuButton
        align="start"
        trigger={
          <button type="button" className="icon-btn small" aria-label="Picture" title="Picture">
            <ImageIcon size={16} />
          </button>
        }
        entries={[
          { label: 'Upload a picture…', icon: <Upload size={16} />, onSelect: onImageUpload },
          { label: 'From this space…', icon: <ImageIcon size={16} />, onSelect: onImageFromSpace },
        ]}
      />
      <button
        type="button"
        className="button secondary small"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onInsert}
        title="Show a file, a folder or an album from this space"
      >
        <Paperclip size={15} /> Insert
      </button>
    </div>
  );
}

function LinkDialog({
  value,
  onClose,
  onSet,
}: {
  value: string | null;
  onClose: () => void;
  onSet: (href: string) => void;
}) {
  const [href, setHref] = useState('');
  useEffect(() => {
    if (value !== null) setHref(value);
  }, [value]);
  const ok =
    !href.trim() ||
    /^(https?:\/\/|mailto:|tel:|\/|#)/i.test(href.trim()) ||
    /^[\w-]+(\.[\w-]+)+/.test(href.trim());
  return (
    <Dialog open={value !== null} onOpenChange={(o) => !o && onClose()} title="Link">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          let h = href.trim();
          if (h && !/^(https?:\/\/|mailto:|tel:|\/|#)/i.test(h)) h = `https://${h}`;
          onSet(h);
        }}
      >
        <div className="field">
          <label htmlFor="page-link-href">Address</label>
          <input
            id="page-link-href"
            type="text"
            autoFocus
            value={href}
            onChange={(e) => setHref(e.target.value)}
            placeholder="https://… or a Keepbox link"
          />
        </div>
        {!ok && <p className="error">That doesn’t look like a web address.</p>}
        <div className="dialog-footer">
          {value && (
            <button type="button" className="button secondary" onClick={() => onSet('')}>
              Remove link
            </button>
          )}
          <span className="grow" />
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button" disabled={!ok}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
