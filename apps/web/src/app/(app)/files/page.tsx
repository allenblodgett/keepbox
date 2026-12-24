import { Suspense } from 'react';
import { serverApi } from '../../../lib/server-api';
import { Explorer } from './explorer';
import type { Space } from './types';

export const metadata = { title: 'Files · Keepbox' };

export default async function FilesPage() {
  const res = await serverApi('/spaces');
  const spaces = res.ok ? ((await res.json()) as Space[]) : [];
  return (
    <Suspense fallback={<p className="empty-state">Loading…</p>}>
      <Explorer spaces={spaces} />
    </Suspense>
  );
}
