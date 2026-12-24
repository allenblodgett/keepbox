import { Suspense } from 'react';
import { LibraryView } from '../library-view';

export default function Page() {
  return (
    <Suspense fallback={<p className="empty-state">Loading…</p>}>
      <LibraryView
        mode="favorites"
        empty={
          <>
            <h2>No favorites yet</h2>
            <p>Tap the heart on a photo to keep it here.</p>
          </>
        }
      />
    </Suspense>
  );
}
