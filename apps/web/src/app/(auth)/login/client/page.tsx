import { redirect } from 'next/navigation';
import { AuthCard } from '../../../../components/auth-card';
import { currentUser } from '../../../../lib/server-api';
import { ApproveClient } from './approve-client';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sign in to an app · Keepbox' };

/** An app asks to sign in (CLOUD-39): sign in here first, then approve it. */
export default async function ClientLoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const flow =
    typeof params.flow === 'string' && /^[0-9a-f-]{36}$/i.test(params.flow) ? params.flow : null;
  const user = await currentUser();
  if (flow && !user) redirect(`/sign-in?next=${encodeURIComponent(`/login/client?flow=${flow}`)}`);
  return (
    <AuthCard title="Sign in to an app">
      {flow && user ? (
        <ApproveClient flow={flow} userName={user.displayName} />
      ) : (
        <p className="lede">This link is incomplete. Start signing in again from the app.</p>
      )}
    </AuthCard>
  );
}
