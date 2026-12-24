import { Suspense } from 'react';
import { PagesView } from './pages-view';

export const metadata = { title: 'Pages · Keepbox' };

export default function PagesPage() {
  return (
    <Suspense fallback={<p className="empty-state">Loading…</p>}>
      <PagesView />
    </Suspense>
  );
}
