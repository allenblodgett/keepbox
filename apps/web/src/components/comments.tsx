'use client';

import { MessageSquare, MoreHorizontal, Pencil, Send, Trash2 } from 'lucide-react';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { api } from '../lib/api';
import { useCurrentUser } from '../lib/current-user';
import { useLive } from '../lib/realtime';
import { DropdownMenuButton } from './ui';
import { StatusDot } from './presence';
import type { Shown } from '../lib/status';

/** Comments and @mentions on a file, folder, photo or album (CLOUD-47). */

export type CommentableType = 'files.node' | 'media.asset' | 'media.album' | 'pages.page';

interface Comment {
  id: string;
  author: { id: string; name: string } | null;
  body: string;
  createdAt: string;
  editedAt: string | null;
  canEdit: boolean;
  canDelete: boolean;
}
interface Thread {
  comments: Comment[];
  people: Record<string, string>;
  canComment: boolean;
  readAt: string | null;
}
interface Person {
  id: string;
  displayName: string;
  email: string;
}

const MENTION = /@\{([0-9a-f-]{36})\}/gi;
const URL_RE = /\bhttps?:\/\/[^\s<>"')\]]+/g;
const MAX = 10_000;

const initials = (name: string) =>
  name
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');

export function relativeTime(iso: string, now = Date.now()) {
  const s = Math.round((now - new Date(iso).getTime()) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return d === 1 ? 'yesterday' : `${d} days ago`;
  return new Date(iso).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(new Date(iso).getFullYear() !== new Date(now).getFullYear() && { year: 'numeric' }),
  });
}

/** Text with links made clickable (never HTML: it's rendered as text nodes). */
function linkify(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(
      <a key={`${key}-${m.index}`} href={m[0]} target="_blank" rel="noopener noreferrer nofollow">
        {m[0]}
      </a>,
    );
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function renderBody(body: string, people: Record<string, string>, me: string | null) {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of body.matchAll(MENTION)) {
    if (m.index > last) out.push(...linkify(body.slice(last, m.index), `t${last}`));
    const id = m[1]!.toLowerCase();
    out.push(
      <span key={`m${m.index}`} className={id === me ? 'mention me' : 'mention'}>
        @{people[id] ?? 'someone'}
      </span>,
    );
    last = m.index + m[0].length;
  }
  if (last < body.length) out.push(...linkify(body.slice(last), `t${last}`));
  return out;
}

/** `@{id}` → `@Name` for editing; remembers who each name stands for. */
function toEditable(body: string, people: Record<string, string>) {
  const picked = new Map<string, string>();
  const text = body.replace(MENTION, (_t, id: string) => {
    const name = people[id.toLowerCase()];
    if (!name) return '';
    picked.set(name, id.toLowerCase());
    return `@${name}`;
  });
  return { text, picked };
}

/** `@Name` → `@{id}` for every person picked from the suggestions. */
function toBody(text: string, picked: Map<string, string>) {
  let body = text;
  // Longest names first, so "@Ann Lee" isn't taken as "@Ann".
  for (const [name, id] of [...picked].sort((a, b) => b[0].length - a[0].length)) {
    body = body.split(`@${name}`).join(`@{${id}}`);
  }
  return body;
}

export function CommentsThread({
  type,
  id,
  onError,
  autoFocus = false,
}: {
  type: CommentableType;
  id: string;
  onError: (message: string) => void;
  autoFocus?: boolean;
}) {
  const me = useCurrentUser()?.id ?? null;
  const [thread, setThread] = useState<Thread | null>(null);
  const [missing, setMissing] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  /** When the thread was last read before this visit: newer comments are marked new. */
  const [newSince, setNewSince] = useState<string | null | undefined>(undefined);
  /** Hidden once the reader replies: they've caught up. */
  const [showNew, setShowNew] = useState(true);
  const list = useRef<HTMLOListElement>(null);
  const atBottom = useRef(true);

  const load = useCallback(async () => {
    try {
      const t = await api<Thread>(`/comments/${type}/${id}`);
      setThread(t);
      setMissing(false);
      setNewSince((prev) => (prev === undefined ? t.readAt : prev));
      if (document.visibilityState === 'visible')
        void api(`/comments/${type}/${id}/read`, { method: 'POST' }).catch(() => {});
    } catch {
      setMissing(true);
    }
  }, [type, id]);

  useEffect(() => {
    setThread(null);
    setNewSince(undefined);
    setShowNew(true);
    setEditing(null);
    void load();
  }, [load]);
  useLive([`comments:${type}:${id}`], () => void load(), 300);

  // Stay at the newest comment unless the reader scrolled up.
  useEffect(() => {
    const el = list.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [thread]);

  const remove = async (commentId: string) => {
    setConfirming(null);
    try {
      await api(`/comments/${commentId}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      onError((err as Error).message);
    }
  };

  if (missing) return <p className="comments-empty">Comments aren’t available here.</p>;
  if (!thread) return <p className="comments-empty">Loading comments…</p>;

  const firstNew = thread.comments.find(
    (c) => newSince !== undefined && c.author?.id !== me && (!newSince || c.createdAt > newSince),
  )?.id;

  return (
    <div className="comments">
      {thread.comments.length === 0 ? (
        <div className="comments-empty">
          <MessageSquare size={28} strokeWidth={1.4} aria-hidden />
          <p>No comments yet.</p>
          {thread.canComment && (
            <p className="hint">Start the conversation, and @mention people.</p>
          )}
        </div>
      ) : (
        <ol
          ref={list}
          className="comment-list"
          aria-label="Comments"
          onScroll={(e) => {
            const el = e.currentTarget;
            atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}
        >
          {thread.comments.map((c) => (
            <Fragment key={c.id}>
              {c.id === firstNew && showNew && (
                <li className="comment-new-divider" aria-label="New comments">
                  <span>New</span>
                </li>
              )}
              <li className="comment">
                <span className="comment-avatar" aria-hidden>
                  {initials(c.author?.name ?? '?')}
                </span>
                <div className="comment-main">
                  <div className="comment-head">
                    <strong>{c.author?.name ?? 'Deleted user'}</strong>
                    <time dateTime={c.createdAt} title={new Date(c.createdAt).toLocaleString()}>
                      {relativeTime(c.createdAt)}
                    </time>
                    {c.editedAt && (
                      <span
                        className="comment-edited"
                        title={new Date(c.editedAt).toLocaleString()}
                      >
                        (edited)
                      </span>
                    )}
                    <span className="grow" />
                    {(c.canEdit || c.canDelete) && editing !== c.id && (
                      <DropdownMenuButton
                        entries={[
                          ...(c.canEdit
                            ? [
                                {
                                  label: 'Edit',
                                  icon: <Pencil size={16} />,
                                  onSelect: () => setEditing(c.id),
                                },
                              ]
                            : []),
                          ...(c.canDelete
                            ? [
                                {
                                  label: 'Delete',
                                  icon: <Trash2 size={16} />,
                                  danger: true,
                                  onSelect: () => setConfirming(c.id),
                                },
                              ]
                            : []),
                        ]}
                        trigger={
                          <button
                            type="button"
                            className="icon-btn small"
                            aria-label={`Actions for ${c.author?.name ?? 'this'} comment`}
                          >
                            <MoreHorizontal size={16} />
                          </button>
                        }
                      />
                    )}
                  </div>
                  {editing === c.id ? (
                    <Composer
                      type={type}
                      id={id}
                      initial={toEditable(c.body, thread.people)}
                      submitLabel="Save"
                      autoFocus
                      onCancel={() => setEditing(null)}
                      onSubmit={async (body) => {
                        await api(`/comments/${c.id}`, { method: 'PATCH', body: { body } });
                        setEditing(null);
                        await load();
                      }}
                      onError={onError}
                    />
                  ) : (
                    <p className="comment-body">{renderBody(c.body, thread.people, me)}</p>
                  )}
                  {confirming === c.id && (
                    <div className="comment-confirm" role="alert">
                      Delete this comment?
                      <button
                        type="button"
                        className="button danger small"
                        onClick={() => void remove(c.id)}
                      >
                        Delete
                      </button>
                      <button
                        type="button"
                        className="button ghost small"
                        onClick={() => setConfirming(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              </li>
            </Fragment>
          ))}
        </ol>
      )}

      {thread.canComment ? (
        <Composer
          type={type}
          id={id}
          submitLabel="Comment"
          autoFocus={autoFocus}
          onSubmit={async (body) => {
            await api(`/comments/${type}/${id}`, { body: { body } });
            atBottom.current = true;
            setShowNew(false);
            await load();
          }}
          onError={onError}
        />
      ) : (
        <p className="comments-readonly">You can read comments here but not add them.</p>
      )}
    </div>
  );
}

/** A text box with @mention suggestions. Enter sends, Shift+Enter starts a new line. */
function Composer({
  type,
  id,
  initial,
  submitLabel,
  autoFocus,
  onSubmit,
  onCancel,
  onError,
}: {
  type: CommentableType;
  id: string;
  initial?: { text: string; picked: Map<string, string> };
  submitLabel: string;
  autoFocus?: boolean;
  onSubmit: (body: string) => Promise<void>;
  onCancel?: () => void;
  onError: (message: string) => void;
}) {
  const [text, setText] = useState(initial?.text ?? '');
  const picked = useRef(new Map(initial?.picked));
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  /** The "@query" being typed: where it starts and what follows the @. */
  const [query, setQuery] = useState<{ start: number; q: string } | null>(null);
  const [suggestions, setSuggestions] = useState<Person[]>([]);
  /** The query the current suggestions answer (so "no one" isn't shown while searching). */
  const [answered, setAnswered] = useState<string | null>(null);
  const [shownById, setShownById] = useState<Map<string, Shown>>(new Map());
  const [active, setActive] = useState(0);
  const listId = useId();

  useEffect(() => {
    if (autoFocus) box.current?.focus();
  }, [autoFocus]);

  const caretAfterRender = useRef<number | null>(null);
  useLayoutEffect(() => {
    const pos = caretAfterRender.current;
    const el = box.current;
    if (pos === null || !el) return;
    caretAfterRender.current = null;
    el.focus();
    el.setSelectionRange(pos, pos);
  }, [text]);

  // Grow with the text, up to a limit.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  useEffect(() => {
    if (!query) {
      setSuggestions([]);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      api<Person[]>(`/comments/${type}/${id}/mentionable?q=${encodeURIComponent(query.q)}`).then(
        (people) => {
          if (!live) return;
          setSuggestions(people);
          setAnswered(query.q);
          setActive(0);
          // Who's around right now (CLOUD-50).
          if (people.length)
            api<{ id: string; shown: Shown }[]>(
              `/status/people?ids=${people.map((p) => p.id).join(',')}`,
            ).then(
              (s) => live && setShownById(new Map(s.map((x) => [x.id, x.shown]))),
              () => {},
            );
        },
        () => live && setSuggestions([]),
      );
    }, 120);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query, type, id]);

  const detect = (value: string, caret: number) => {
    // An @ at the start or after whitespace, followed by up to 30 name characters.
    const m = /(^|\s)@([^\s@]{0,30})$/.exec(value.slice(0, caret));
    setQuery(m ? { start: caret - m[2]!.length - 1, q: m[2]! } : null);
  };

  const pick = (p: Person) => {
    if (!query) return;
    const el = box.current!;
    const caret = el.selectionStart;
    const before = text.slice(0, query.start);
    const after = text.slice(caret);
    const insert = `@${p.displayName} `;
    picked.current.set(p.displayName, p.id);
    const next = before + insert + after;
    // The caret goes after the name in the same render, before the next keystroke.
    caretAfterRender.current = before.length + insert.length;
    setText(next);
    setQuery(null);
  };

  const send = async () => {
    const body = toBody(text.trim(), picked.current);
    if (!body || busy) return;
    setBusy(true);
    try {
      await onSubmit(body);
      if (!initial) {
        setText('');
        picked.current.clear();
      }
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (query && suggestions.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setActive((i) => (i + step + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pick(suggestions[active]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setQuery(null);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    } else if (e.key === 'Escape' && onCancel) {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };

  const open = query !== null && suggestions.length > 0;
  const tooLong = text.length > MAX;
  const label = useMemo(() => (initial ? 'Edit comment' : 'Write a comment'), [initial]);

  return (
    <form
      className="comment-composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className="composer-box">
        <textarea
          ref={box}
          rows={1}
          aria-label={label}
          placeholder={initial ? undefined : 'Write a comment… (@ to mention)'}
          value={text}
          maxLength={MAX + 100}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open ? `${listId}-${active}` : undefined}
          onChange={(e) => {
            setText(e.target.value);
            detect(e.target.value, e.target.selectionStart);
          }}
          onKeyDown={onKeyDown}
          onBlur={() => setTimeout(() => setQuery(null), 150)}
        />
        {open && (
          <ul className="mention-suggestions" role="listbox" id={listId} aria-label="People">
            {suggestions.map((p, i) => (
              <li
                key={p.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(p);
                }}
                onMouseEnter={() => setActive(i)}
              >
                <span className="comment-avatar small avatar" aria-hidden>
                  {initials(p.displayName)}
                  {shownById.get(p.id) && <StatusDot shown={shownById.get(p.id)!} label={false} />}
                </span>
                <span className="grow">
                  {p.displayName}
                  <small>{p.email}</small>
                </span>
              </li>
            ))}
          </ul>
        )}
        {query !== null &&
          suggestions.length === 0 &&
          answered === query.q &&
          query.q.length > 0 && (
            <p className="mention-none" role="status">
              Only people who can see this can be mentioned.
            </p>
          )}
      </div>
      <div className="composer-actions">
        {tooLong && (
          <span className="field-error">Too long ({text.length.toLocaleString()} / 10,000)</span>
        )}
        <span className="grow" />
        {onCancel && (
          <button type="button" className="button ghost small" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button
          type="submit"
          className="button small"
          disabled={busy || !text.trim() || tooLong}
          aria-label={submitLabel}
        >
          <Send size={14} /> {submitLabel}
        </button>
      </div>
    </form>
  );
}

/** A small count badge for lists: total comments, highlighted when some are unread. */
export function CommentBadge({
  count,
  onClick,
}: {
  count: { total: number; unread: number } | undefined;
  onClick: () => void;
}) {
  if (!count || count.total === 0) return null;
  const label = count.unread
    ? `${count.unread} unread of ${count.total} comments`
    : `${count.total} comment${count.total === 1 ? '' : 's'}`;
  return (
    <button
      type="button"
      className={count.unread ? 'comment-badge unread' : 'comment-badge'}
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <MessageSquare size={13} aria-hidden /> {count.unread || count.total}
    </button>
  );
}
