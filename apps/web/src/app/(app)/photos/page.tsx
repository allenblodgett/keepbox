import { Suspense } from 'react';
import { LibraryView } from './library-view';

export default function Page() {
  return (
    <Suspense fallback={<p className="empty-state">Loading…</p>}>
      <LibraryView
        mode="timeline"
        empty={
          <>
            <h2>No photos or videos yet</h2>
            <p>
              Use Upload, or drop photos and videos here. They’re sorted by when they were taken.
            </p>
          </>
        }
      />
    </Suspense>
  );
}
