import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { AppShell } from '../../components/app-shell';
import { currentUser, needsSetup, serverApi } from '../../lib/server-api';
import type { Space } from './files/types';

export const dynamic = 'force-dynamic';

export default async function AppLayout({ children }: { children: ReactNode }) {
  if (await needsSetup()) redirect('/setup');
  const user = await currentUser();
  if (!user) redirect('/sign-in');
  if (user.mustChangePassword) redirect('/change-password');
  const res = await serverApi('/spaces');
  const spaces = res.ok ? ((await res.json()) as Space[]) : [];

  return (
    <AppShell user={user} spaces={spaces}>
      {children}
    </AppShell>
  );
}
