'use client';

import { ArrowLeft, Eye, EyeOff, Merge } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Dialog, useToast } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { LibraryView } from '../../library-view';
import { faceUrl, type Person } from '../../types';

type PersonDetail = Person & { spaceId: string; canEdit: boolean };

/** One person (CLOUD-44): their photos, and naming, hiding or merging them. */
export function PersonView({ id }: { id: string }) {
  const router = useRouter();
  const toast = useToast();
  const [person, setPerson] = useState<PersonDetail | null>(null);
  const [name, setName] = useState('');
  const [merging, setMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const p = await api<PersonDetail>(`/media/people/${id}`);
      setPerson(p);
      setName(p.name ?? '');
    } catch (err) {
      setError((err as Error).message);
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  async function patch(body: Record<string, unknown>, message?: string) {
    try {
      const r = await api<{ id: string; merged: boolean }>(`/media/people/${id}`, {
        method: 'PATCH',
        body,
      });
      if (r.merged) {
        toast.show(`Merged with the existing “${String(body.name)}”`);
        router.replace(`/photos/people/${r.id}`);
        return;
      }
      if (message) toast.show(message);
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  if (error && !person)
    return (
      <main className="explorer photos-page">
        <div className="alert error">{error}</div>
      </main>
    );
  if (!person)
    return (
      <main className="explorer photos-page">
        <p className="meta">Loading…</p>
      </main>
    );

  const heading = (
    <div className="person-header">
      <Link href="/photos/people" className="icon-btn" aria-label="All people">
        <ArrowLeft size={20} />
      </Link>
      {person.coverFaceId && (
        <img className="avatar-face" src={faceUrl(person.coverFaceId, 128)} alt="" />
      )}
      {person.canEdit ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && name.trim() !== person.name) void patch({ name: name.trim() });
          }}
        >
          <label htmlFor="person-name" className="sr-only">
            Name
          </label>
          <input
            id="person-name"
            type="text"
            placeholder="Add a name"
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() =>
              name.trim() && name.trim() !== person.name && void patch({ name: name.trim() })
            }
          />
        </form>
      ) : (
        <h1 className="page-title">{person.name ?? 'Unnamed'}</h1>
      )}
      <span className="meta">
        {person.photoCount.toLocaleString()} {person.photoCount === 1 ? 'photo' : 'photos'}
      </span>
      {person.canEdit && (
        <>
          <button type="button" className="button ghost" onClick={() => setMerging(true)}>
            <Merge size={16} /> Merge
          </button>
          <button
            type="button"
            className="button ghost"
            onClick={() =>
              void patch(
                { hidden: !person.hidden },
                person.hidden ? 'Shown in People again' : 'Hidden from People',
              )
            }
          >
            {person.hidden ? <Eye size={16} /> : <EyeOff size={16} />}{' '}
            {person.hidden ? 'Show' : 'Hide'}
          </button>
        </>
      )}
    </div>
  );

  return (
    <>
      <LibraryView
        mode="timeline"
        personId={id}
        heading={heading}
        empty={<p>No photos of this person right now.</p>}
      />
      {merging && (
        <MergeDialog
          person={person}
          onClose={() => setMerging(false)}
          onMerged={(into) => {
            setMerging(false);
            toast.show('Merged');
            router.replace(`/photos/people/${into}`);
          }}
        />
      )}
    </>
  );
}

/** Puts this person together with another one (the other keeps their name). */
function MergeDialog({
  person,
  onClose,
  onMerged,
}: {
  person: PersonDetail;
  onClose: () => void;
  onMerged: (into: string) => void;
}) {
  const [others, setOthers] = useState<Person[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<Person[]>(`/media/people?spaceId=${person.spaceId}`).then(
      (list) => setOthers(list.filter((p) => p.id !== person.id)),
      (err: Error) => setError(err.message),
    );
  }, [person]);

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Merge ${person.name ?? 'this person'} with…`}
      description="Their photos join the person you pick. Use this when the same person was found twice."
    >
      {error && <div className="alert error">{error}</div>}
      {others === null ? (
        <p className="meta">Loading…</p>
      ) : others.length === 0 ? (
        <p className="meta">There’s nobody else in this library yet.</p>
      ) : (
        <ul className="album-pick">
          {others.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                onClick={() =>
                  void api(`/media/people/${p.id}/merge`, { body: { ids: [person.id] } })
                    .then(() => onMerged(p.id))
                    .catch((err: Error) => setError(err.message))
                }
              >
                {p.coverFaceId && (
                  <img
                    className="face-thumb"
                    src={faceUrl(p.coverFaceId, 96)}
                    alt=""
                    width={32}
                    height={32}
                  />
                )}
                <span className="grow">{p.name ?? 'Unnamed'}</span>
                <span className="meta">{p.photoCount}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
