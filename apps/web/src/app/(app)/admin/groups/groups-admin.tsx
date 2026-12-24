'use client';

import { Plus, Trash2, UserRound, UsersRound } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { PrincipalPicker, type Principal } from '../../../../components/principal-picker';
import { Dialog, useToast } from '../../../../components/ui';
import { api, formText } from '../../../../lib/api';
import { ConfirmDialog } from '../../files/dialogs';

interface Group {
  id: string;
  name: string;
  description: string | null;
  memberCount: number;
}

interface Member {
  userId: string;
  displayName: string;
  email: string;
  role: 'member' | 'manager';
}

/** Admin → Groups (CLOUD-42): groups grant access to spaces and shares all at once. */
export function GroupsAdmin() {
  const toast = useToast();
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Group | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      setGroups(await api<Group[]>('/groups'));
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <main className="explorer admin-page">
      <div className="explorer-header">
        <div className="header-row">
          <h1 className="page-title">Groups</h1>
          <span className="grow" />
          <button type="button" className="button" onClick={() => setCreating(true)}>
            <Plus size={16} /> New group
          </button>
        </div>
        <p className="meta" style={{ margin: 0 }}>
          Add a group to a team space or share once, and everyone in it gets access. Group managers
          can change membership without being administrators.
        </p>
      </div>
      <ErrorAlert message={error} />

      {groups === null ? (
        <p className="meta">Loading…</p>
      ) : groups.length === 0 ? (
        <div className="empty-state">
          <UsersRound size={48} strokeWidth={1.3} />
          <h2>No groups yet</h2>
          <p className="meta">Create one for a family, team or project.</p>
        </div>
      ) : (
        <div className="pool-grid">
          {groups.map((g) => (
            <button
              key={g.id}
              type="button"
              className="pool-card group-card"
              onClick={() => setOpen(g)}
            >
              <header>
                <span className="pool-icon" aria-hidden="true">
                  <UsersRound size={20} />
                </span>
                <div className="grow">
                  <h3>{g.name}</h3>
                  <span className="meta">
                    {g.memberCount} {g.memberCount === 1 ? 'person' : 'people'}
                  </span>
                </div>
              </header>
              {g.description && (
                <p className="meta" style={{ margin: 0 }}>
                  {g.description}
                </p>
              )}
            </button>
          ))}
        </div>
      )}

      {creating && (
        <GroupFormDialog
          onClose={() => setCreating(false)}
          onSaved={(g) => {
            setCreating(false);
            toast.show(`Created “${g.name}”`);
            void load().then(() =>
              setOpen({ ...g, description: g.description ?? null, memberCount: 0 }),
            );
          }}
        />
      )}
      {open && (
        <GroupDialog
          group={open}
          onClose={() => {
            setOpen(null);
            void load();
          }}
          onDeleted={() => {
            toast.show(`Deleted “${open.name}”`);
            setOpen(null);
            void load();
          }}
        />
      )}
    </main>
  );
}

function GroupFormDialog({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: (g: { id: string; name: string; description: string | null }) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const name = formText(f, 'name').trim();
    const description = formText(f, 'description').trim();
    api<{ id: string; name: string }>('/groups', {
      body: { name, ...(description && { description }) },
    })
      .then((g) => onSaved({ ...g, description: description || null }))
      .catch((err: Error) => setError(err.message));
  }
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="New group">
      <form className="form" onSubmit={submit}>
        <ErrorAlert message={error} />
        <div className="field">
          <label htmlFor="group-name">Name</label>
          <input
            id="group-name"
            name="name"
            type="text"
            required
            maxLength={100}
            autoComplete="off"
          />
        </div>
        <div className="field">
          <label htmlFor="group-description">Description (optional)</label>
          <input
            id="group-description"
            name="description"
            type="text"
            maxLength={500}
            autoComplete="off"
          />
        </div>
        <div className="actions">
          <button type="submit" className="button">
            Create group
          </button>
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function GroupDialog({
  group,
  onClose,
  onDeleted,
}: {
  group: Group;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const toast = useToast();
  const [members, setMembers] = useState<Member[] | null>(null);
  const [name, setName] = useState(group.name);
  const [description, setDescription] = useState(group.description ?? '');
  const [picked, setPicked] = useState<Principal | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const load = useCallback(async () => {
    try {
      setMembers(await api<Member[]>(`/groups/${group.id}/members`));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [group.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const exclude = useMemo(() => new Set(members?.map((m) => m.userId)), [members]);
  const run = (p: Promise<unknown>, message: string) =>
    p
      .then(() => {
        setError(null);
        toast.show(message);
        return load();
      })
      .catch((err: Error) => setError(err.message));

  const dirty = name.trim() !== group.name || description.trim() !== (group.description ?? '');

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={group.name} wide>
      <ErrorAlert message={error} />
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          void run(
            api(`/groups/${group.id}`, {
              method: 'PATCH',
              body: { name: name.trim(), description: description.trim() || null },
            }),
            'Saved',
          );
        }}
      >
        <div className="two-col">
          <div className="field">
            <label htmlFor="g-name">Name</label>
            <input
              id="g-name"
              type="text"
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="g-description">Description</label>
            <input
              id="g-description"
              type="text"
              maxLength={500}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
        </div>
        {dirty && (
          <div className="actions">
            <button type="submit" className="button secondary">
              Save details
            </button>
          </div>
        )}
      </form>

      <h3 className="share-heading">Members</h3>
      <form
        className="share-add"
        onSubmit={(e) => {
          e.preventDefault();
          if (!picked) return;
          const who = picked;
          setPicked(null);
          void run(
            api(`/groups/${group.id}/members/${who.id}`, {
              method: 'PUT',
              body: { role: 'member' },
            }),
            `Added ${who.name}`,
          );
        }}
      >
        <PrincipalPicker
          kinds={['user']}
          exclude={exclude}
          picked={picked}
          onPick={setPicked}
          label="Add a person"
          placeholder="Add a person by name or email"
        />
        <button type="submit" className="button" disabled={!picked}>
          Add
        </button>
      </form>
      {members === null ? (
        <p className="meta">Loading…</p>
      ) : members.length === 0 ? (
        <p className="meta">Nobody yet.</p>
      ) : (
        <ul className="share-list member-list">
          {members.map((m) => (
            <li key={m.userId}>
              <span className="avatar small" aria-hidden="true">
                <UserRound size={14} />
              </span>
              <span className="grow">
                {m.displayName}
                <small>{m.email}</small>
              </span>
              <label htmlFor={`grole-${m.userId}`} className="sr-only">
                Role for {m.displayName}
              </label>
              <select
                id={`grole-${m.userId}`}
                className="select"
                value={m.role}
                onChange={(e) =>
                  void run(
                    api(`/groups/${group.id}/members/${m.userId}`, {
                      method: 'PUT',
                      body: { role: e.target.value },
                    }),
                    e.target.value === 'manager'
                      ? `${m.displayName} can now manage the group`
                      : 'Saved',
                  )
                }
              >
                <option value="member">Member</option>
                <option value="manager">Manager</option>
              </select>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Remove ${m.displayName}`}
                onClick={() =>
                  void run(
                    api(`/groups/${group.id}/members/${m.userId}`, { method: 'DELETE' }),
                    `Removed ${m.displayName}`,
                  )
                }
              >
                <Trash2 size={16} />
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="actions" style={{ justifyContent: 'space-between' }}>
        <button type="button" className="button danger" onClick={() => setConfirmDelete(true)}>
          <Trash2 size={16} /> Delete group…
        </button>
        <button type="button" className="button secondary" onClick={onClose}>
          Done
        </button>
      </div>
      <ConfirmDialog
        open={confirmDelete}
        title={`Delete “${group.name}”?`}
        body="Its members lose any access the group gave them: team spaces it belongs to and things shared with it. People’s accounts and files aren’t affected."
        confirmLabel="Delete group"
        onClose={() => setConfirmDelete(false)}
        onConfirm={() => {
          setConfirmDelete(false);
          api(`/groups/${group.id}`, { method: 'DELETE' })
            .then(onDeleted)
            .catch((err: Error) => setError(err.message));
        }}
      />
    </Dialog>
  );
}
