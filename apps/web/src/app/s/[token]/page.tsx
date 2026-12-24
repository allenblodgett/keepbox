import { Suspense } from 'react';
import { ToastProvider } from '../../../components/ui';
import { PublicLink } from './public-link';

export const metadata = {
  title: 'Shared with you · Keepbox',
  // Shared links must never end up in search engines.
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default async function SharedLinkPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return (
    <ToastProvider>
      <Suspense fallback={<p className="empty-state">Loading…</p>}>
        <PublicLink token={token} />
      </Suspense>
    </ToastProvider>
  );
}
