import 'server-only';
import type { User } from '@keepbox/contracts';
import { cookies } from 'next/headers';

const API_URL = process.env.API_INTERNAL_URL ?? 'http://localhost:4000';

/** Calls the API from a server component, forwarding the browser's session cookie. */
export async function serverApi(path: string): Promise<Response> {
  const jar = await cookies();
  return fetch(`${API_URL}/api/v1${path}`, {
    headers: { cookie: jar.toString() },
    cache: 'no-store',
  });
}

export async function needsSetup(): Promise<boolean> {
  const res = await serverApi('/setup');
  if (!res.ok) throw new Error(`setup status failed: ${res.status}`);
  return ((await res.json()) as { needsSetup: boolean }).needsSetup;
}

/** The signed-in user, or null when there's no fully signed-in session. */
export async function currentUser(): Promise<User | null> {
  const res = await serverApi('/auth/session');
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`session lookup failed: ${res.status}`);
  return ((await res.json()) as { user: User }).user;
}
