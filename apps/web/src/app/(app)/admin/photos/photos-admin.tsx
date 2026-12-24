'use client';

import { ScanFace } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ErrorAlert } from '../../../../components/auth-card';
import { useToast } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { ConfirmDialog } from '../../files/dialogs';

/** Admin → Photos (CLOUD-44): whether this installation may recognise faces at all. */
export function PhotosAdmin() {
  const toast = useToast();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ enabled: boolean }>('/admin/faces').then(
      (r) => setEnabled(r.enabled),
      (err: Error) => setError(err.message),
    );
  }, []);

  async function save(on: boolean) {
    try {
      await api('/admin/faces', { method: 'PUT', body: { enabled: on } });
      setEnabled(on);
      toast.show(
        on
          ? 'Face recognition allowed. Library owners can now turn it on.'
          : 'Face recognition is off, and every face was forgotten',
      );
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <main className="explorer admin-page settings-page">
      <div className="explorer-header">
        <h1 className="page-title">Photos</h1>
      </div>
      <ErrorAlert message={error} />
      <section className="people-notice" aria-labelledby="faces-heading">
        <ScanFace size={32} strokeWidth={1.4} />
        <h2 id="faces-heading" style={{ margin: 0 }}>
          Face recognition
        </h2>
        <p>
          Finds faces in photos and groups them into people, entirely on this server, with open
          models (YuNet and SFace from OpenCV). Nothing is sent anywhere.
        </p>
        <p className="meta">
          Faces are biometric data, which privacy laws such as the GDPR and BIPA treat as sensitive.
          When allowed here, it still stays off until a library’s owner turns it on for that
          library. Turning it off here forgets every face in every library.
        </p>
        {enabled !== null && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600 }}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => (e.target.checked ? void save(true) : setConfirmOff(true))}
            />{' '}
            Allow face recognition on this installation
          </label>
        )}
      </section>
      <ConfirmDialog
        open={confirmOff}
        title="Turn off face recognition everywhere?"
        body="Every face found and every name given, in every library, is forgotten. Photos aren’t affected. This can’t be undone."
        confirmLabel="Turn off and forget faces"
        onClose={() => setConfirmOff(false)}
        onConfirm={() => {
          setConfirmOff(false);
          void save(false);
        }}
      />
    </main>
  );
}
