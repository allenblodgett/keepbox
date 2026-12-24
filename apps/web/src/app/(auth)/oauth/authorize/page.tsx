import { redirect } from 'next/navigation';
import { AuthCard } from '../../../../components/auth-card';
import { currentUser } from '../../../../lib/server-api';
import { Consent } from './consent';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Connect an app · Keepbox' };

const KEYS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'scope',
  'state',
  'code_challenge',
  'code_challenge_method',
  'resource',
] as const;

/** OAuth authorization endpoint (CLOUD-56): sign in, then the consent screen. */
export default async function AuthorizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = await searchParams;
  const params: Record<string, string> = {};
  for (const k of KEYS) if (typeof raw[k] === 'string') params[k] = raw[k];
  const user = await currentUser();
  if (!user) {
    const here = `/oauth/authorize?${new URLSearchParams(params).toString()}`;
    redirect(`/sign-in?next=${encodeURIComponent(here)}`);
  }
  return (
    <AuthCard title="Connect an app">
      <Consent params={params} userName={user.displayName} email={user.email} />
    </AuthCard>
  );
}
