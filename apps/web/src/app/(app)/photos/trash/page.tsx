import { Suspense } from 'react';
import { LibraryView } from '../library-view';

export default function Page() {
  return (
    <Suspense fallback={<p className="empty-state">Loading…</p>}>
      <LibraryView
        mode="trash"
        empty={
          <>
            <h2>The trash is empty</h2>
          </>
        }
      />
    </Suspense>
  );
}
