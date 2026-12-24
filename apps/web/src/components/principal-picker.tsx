'use client';

import { UserRound, UsersRound } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { useStatuses } from '../lib/status';
import { StatusDot } from './presence';

export interface Principal {
  type: 'user' | 'group';
  id: string;
  name: string;
  detail: string;
}

/**
 * Search box for people (and optionally groups) on this installation. Used by
 * space settings and group membership; picks one at a time.
 */
export function PrincipalPicker({
  kinds,
  exclude,
  picked,
  onPick,
  label,
  placeholder,
}: {
  kinds: ('user' | 'group')[];
  exclude: Set<string>;
  picked: Principal | null;
  onPick: (p: Principal | null) => void;
  label: string;
  placeholder: string;
}) {
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(0);
  /** The query the user results belong to (null while a search is running). */
  const [searched, setSearched] = useState<string | null>(null);
  const [users, setUsers] = useState<Principal[]>([]);
  const [groups, setGroups] = useState<Principal[]>([]);
  const wantGroups = kinds.includes('group');
  const wantUsers = kinds.includes('user');

  useEffect(() => {
    if (!wantGroups) return;
    api<{ id: string; name: string; memberCount: number }[]>('/groups')
      .then((gs) =>
        setGroups(
          gs.map((g) => ({
            type: 'group',
            id: g.id,
            name: g.name,
            detail: `Group · ${g.memberCount} ${g.memberCount === 1 ? 'person' : 'people'}`,
          })),
        ),
      )
      .catch(() => {});
  }, [wantGroups]);

  useEffect(() => {
    const q = query.trim();
    if (!wantUsers || q.length < 2 || picked) {
      setUsers([]);
      setSearched(null);
      return;
    }
    setSearched(null);
    const t = setTimeout(() => {
      api<{ id: string; displayName: string; email: string }[]>(
        `/directory/users?q=${encodeURIComponent(q)}`,
      )
        .then((us) => {
          setUsers(
            us.map((u) => ({ type: 'user', id: u.id, name: u.displayName, detail: u.email })),
          );
          setSearched(q);
        })
        .catch(() => {
          setUsers([]);
          setSearched(q);
        });
    }, 200);
    return () => clearTimeout(t);
  }, [query, picked, wantUsers]);

  const suggestions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (picked) return [];
    // Groups show as soon as the box is focused; people once two letters are typed.
    const matchingGroups = groups.filter((g) => !q || g.name.toLowerCase().includes(q));
    return [...(q.length >= 2 ? users : []), ...matchingGroups]
      .filter((c) => !exclude.has(c.id))
      .slice(0, 8);
  }, [users, groups, query, picked, exclude]);
  const statuses = useStatuses(suggestions.filter((c) => c.type === 'user').map((c) => c.id));

  const q = query.trim();
  // What to say when there's nothing to pick.
  const hint =
    picked || !focused
      ? null
      : suggestions.length
        ? null
        : wantUsers && q.length === 1
          ? 'Keep typing: names and emails match from two letters.'
          : wantUsers && q.length >= 2 && searched !== q
            ? 'Searching…'
            : q
              ? `No one on this installation matches “${q}”.`
              : wantUsers
                ? 'Type a name or email.'
                : null;
  const open = focused && suggestions.length > 0;
  const pick = (c: Principal | undefined) => {
    if (!c) return;
    setQuery('');
    setActive(0);
    onPick(c);
  };

  const id = `picker-${label.replace(/\W+/g, '-').toLowerCase()}`;
  return (
    <div className="share-search">
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      {picked ? (
        <div className="chip">
          {picked.type === 'group' ? <UsersRound size={15} /> : <UserRound size={15} />}
          {picked.name}
          <button
            type="button"
            aria-label={`Remove ${picked.name}`}
            onClick={() => {
              onPick(null);
              setQuery('');
            }}
          >
            ×
          </button>
        </div>
      ) : (
        <input
          id={id}
          type="text"
          autoComplete="off"
          placeholder={placeholder}
          role="combobox"
          aria-expanded={open}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={
            open ? `${id}-${Math.min(active, suggestions.length - 1)}` : undefined
          }
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(e) => {
            if (!open) return;
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, suggestions.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              pick(suggestions[Math.min(active, suggestions.length - 1)]);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
      )}
      {hint && (
        <p className="suggestions-hint meta" role="status">
          {hint}
        </p>
      )}
      {open && (
        <ul className="suggestions" role="listbox" id={`${id}-list`} aria-label="Suggestions">
          {suggestions.map((c, i) => (
            <li key={`${c.type}-${c.id}`}>
              <button
                type="button"
                role="option"
                id={`${id}-${i}`}
                tabIndex={-1}
                aria-selected={i === Math.min(active, suggestions.length - 1)}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(c)}
              >
                {c.type === 'group' ? <UsersRound size={16} /> : <UserRound size={16} />}
                {c.type === 'user' && statuses.get(c.id) && (
                  <StatusDot shown={statuses.get(c.id)!.shown} />
                )}
                <span>
                  {c.name}
                  <small>{c.detail}</small>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
