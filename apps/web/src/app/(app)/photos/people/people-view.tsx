'use client';

import { ArrowRight, Check, EyeOff, ScanFace, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { idParam } from '../../../../lib/ids';
import { ConfirmDialog } from '../../files/dialogs';
import { faceUrl, type FaceSettings, type FaceSuggestion, type Person } from '../types';

interface Space {
  id: string;
  name: string;
  kind: string;
}

/**
 * People (CLOUD-44): everyone recognised in a library, the "Is this …?"
 * questions, and the switch that turns face recognition on or off.
 */
export function PeopleView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const toast = useToast();
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [settings, setSettings] = useState<FaceSettings | null>(null);
  const [people, setPeople] = useState<Person[] | null>(null);
  const [suggestions, setSuggestions] = useState<FaceSuggestion[]>([]);
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [confirmOff, setConfirmOff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hidden = params.get('hidden') === '1';

  useEffect(() => {
    api<Space[]>('/spaces').then(setSpaces, (err: Error) => setError(err.message));
  }, []);
  const spaceId =
    idParam(params.get('space')) ?? spaces.find((s) => s.kind === 'personal')?.id ?? null;

  const load = useCallback(async () => {
    if (!spaceId) return;
    try {
      const s = await api<FaceSettings>(`/media/faces/settings?spaceId=${spaceId}`);
      setSettings(s);
      if (!s.enabled) {
        setPeople([]);
        setSuggestions([]);
        return;
      }
      setPeople(await api<Person[]>(`/media/people?spaceId=${spaceId}&hidden=${hidden}`));
      setSuggestions(
        s.canEdit ? await api<FaceSuggestion[]>(`/media/faces/suggestions?spaceId=${spaceId}`) : [],
      );
    } catch (err) {
      setError((err as Error).message);
    }
  }, [spaceId, hidden]);

  useEffect(() => {
    void load();
  }, [load]);

  // While a library is being scanned, keep the count (and people) fresh.
  const scanning = !!settings?.enabled && settings.scanned < settings.total;
  useEffect(() => {
    if (!scanning) return;
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
  }, [scanning, load]);

  async function setEnabled(enabled: boolean) {
    if (!spaceId) return;
    try {
      await api('/media/faces/settings', { method: 'PUT', body: { spaceId, enabled } });
      toast.show(
        enabled
          ? 'Face recognition is on. Looking through your library…'
          : 'Face recognition is off, and every face it found was forgotten',
      );
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const keyOf = (s: FaceSuggestion) =>
    s.kind === 'face' ? `f:${s.faceId}:${s.person.id}` : `p:${s.fromPersonId}:${s.person.id}`;
  const question = suggestions.find((s) => !skipped.has(keyOf(s)));

  async function answer(s: FaceSuggestion, same: boolean) {
    try {
      await api('/media/faces/suggestions/answer', {
        body:
          s.kind === 'face'
            ? { kind: 'face', faceId: s.faceId, personId: s.person.id, same }
            : { kind: 'person', fromPersonId: s.fromPersonId, personId: s.person.id, same },
      });
      setSkipped((k) => new Set(k).add(keyOf(s)));
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    router.replace(`${pathname}${next.size ? `?${next.toString()}` : ''}`);
  };

  return (
    <main className="explorer photos-page">
      <div className="explorer-header">
        <div className="header-row">
          <h1 className="page-title">{hidden ? 'Hidden people' : 'People'}</h1>
          <span className="grow" />
          {settings?.enabled && (
            <Link className="button ghost" href={hidden ? pathname : `${pathname}?hidden=1`}>
              {hidden ? (
                'Show people'
              ) : (
                <>
                  <EyeOff size={16} /> Hidden
                </>
              )}
            </Link>
          )}
          {spaces.length > 1 && (
            <>
              <label htmlFor="people-space" className="sr-only">
                Library
              </label>
              <select
                id="people-space"
                className="select"
                value={spaceId ?? ''}
                onChange={(e) => setParam('space', e.target.value)}
              >
                {spaces.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.kind === 'personal' ? 'My library' : s.name}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>
      </div>
      {error && <div className="alert error">{error}</div>}

      {settings === null ? (
        <p className="meta">Loading…</p>
      ) : !settings.enabled ? (
        <div className="people-notice">
          <ScanFace size={40} strokeWidth={1.4} />
          <h2 style={{ margin: 0 }}>Find the people in your photos</h2>
          <p>
            Keepbox can recognise faces and group the photos each person is in, so you can name them
            and find them later. It all happens on this server: no photo or face leaves it.
          </p>
          {!settings.allowed ? (
            <p className="meta">
              Face recognition is turned off for this installation. An administrator can allow it
              under Administration → Photos.
            </p>
          ) : settings.canChange ? (
            <>
              <p className="meta">
                Faces are biometric data. Make sure the people in this library are happy for it to
                be on. You can turn it off at any time, which forgets every face found.
              </p>
              <div>
                <button type="button" className="button" onClick={() => void setEnabled(true)}>
                  <ScanFace size={16} /> Turn on face recognition
                </button>
              </div>
            </>
          ) : (
            <p className="meta">Only the library’s owners can turn it on.</p>
          )}
        </div>
      ) : (
        <>
          {scanning && (
            <p className="meta" role="status">
              Looking for faces: {settings.scanned.toLocaleString()} of{' '}
              {settings.total.toLocaleString()} items so far.
            </p>
          )}

          {question && !hidden && (
            <section className="suggestion-card" aria-label="Is this the same person?">
              <div className="suggestion-faces">
                <img
                  className="avatar-face"
                  src={faceUrl(
                    question.kind === 'face' ? question.faceId : (question.fromCoverFaceId ?? ''),
                    176,
                  )}
                  alt=""
                />
                <ArrowRight className="arrow" size={20} aria-hidden="true" />
                {question.person.coverFaceId && (
                  <img
                    className="avatar-face"
                    src={faceUrl(question.person.coverFaceId, 176)}
                    alt=""
                  />
                )}
              </div>
              <span />
              <div>
                <h2>Is this {question.person.name}?</h2>
                <p className="meta" style={{ margin: 0 }}>
                  {question.kind === 'face'
                    ? 'This face looks like them, but not enough to be sure.'
                    : `A group of ${question.fromFaceCount} faces that looks like them.`}
                </p>
                <div className="suggestion-actions">
                  <button
                    type="button"
                    className="button"
                    onClick={() => void answer(question, true)}
                  >
                    <Check size={16} /> Yes
                  </button>
                  <button
                    type="button"
                    className="button ghost"
                    onClick={() => void answer(question, false)}
                  >
                    <X size={16} /> No
                  </button>
                  <button
                    type="button"
                    className="button ghost"
                    onClick={() => setSkipped((k) => new Set(k).add(keyOf(question)))}
                  >
                    Skip
                  </button>
                  {question.kind === 'face' && (
                    <Link className="button ghost" href={`/photos?open=${question.assetId}`}>
                      See the photo
                    </Link>
                  )}
                </div>
              </div>
            </section>
          )}

          {people === null ? (
            <p className="meta">Loading…</p>
          ) : people.length === 0 ? (
            <div className="empty-state">
              <ScanFace size={56} strokeWidth={1.2} />
              <h2>{hidden ? 'No hidden people' : 'No people yet'}</h2>
              <p>
                {hidden
                  ? 'People you hide are kept here, out of the way.'
                  : 'Someone appears here once they’re in at least five photos, or once you name a face in a photo’s info panel.'}
              </p>
            </div>
          ) : (
            <ul className="people-grid" aria-label="People">
              {people.map((p) => (
                <li key={p.id}>
                  <Link href={`/photos/people/${p.id}`} className="person-card">
                    {p.coverFaceId ? (
                      <img
                        className="avatar-face"
                        src={faceUrl(p.coverFaceId, 224)}
                        alt=""
                        loading="lazy"
                      />
                    ) : (
                      <span className="avatar-face" />
                    )}
                    {p.name ? (
                      <strong>{p.name}</strong>
                    ) : (
                      <strong className="unnamed">Add a name</strong>
                    )}
                    <small>
                      {p.photoCount.toLocaleString()} {p.photoCount === 1 ? 'photo' : 'photos'}
                    </small>
                  </Link>
                </li>
              ))}
            </ul>
          )}

          {settings.canChange && !hidden && (
            <p className="meta">
              <button type="button" className="link-btn" onClick={() => setConfirmOff(true)}>
                Turn off face recognition for this library
              </button>
            </p>
          )}
        </>
      )}
      <ConfirmDialog
        open={confirmOff}
        title="Turn off face recognition?"
        body="Every face found in this library, and every name you gave, is forgotten. Your photos aren’t affected. If you turn it on again, faces are found again but names must be given again."
        confirmLabel="Turn off and forget faces"
        onClose={() => setConfirmOff(false)}
        onConfirm={() => {
          setConfirmOff(false);
          void setEnabled(false);
        }}
      />
    </main>
  );
}
