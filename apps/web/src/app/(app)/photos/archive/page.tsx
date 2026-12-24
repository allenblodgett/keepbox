import { Suspense } from 'react';
import { LibraryView } from '../library-view';

export default function Page() {
  return (
    <Suspense fallback={<p className="empty-state">Loading…</p>}>
      <LibraryView
        mode="archive"
        empty={
          <>
            <h2>The archive is empty</h2>
            <p>
              Archive screenshots, receipts and the like to keep them out of your timeline without
              deleting them.
            </p>
          </>
        }
      />
    </Suspense>
  );
}
