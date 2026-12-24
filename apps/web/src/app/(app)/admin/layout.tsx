import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { currentUser } from '../../../lib/server-api';

/** Admin pages: administrators only (the API enforces this too). */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  const user = await currentUser();
  if (!user?.isAdmin) redirect('/files');
  return children;
}
