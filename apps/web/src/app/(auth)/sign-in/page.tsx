import { redirect } from 'next/navigation';
import { AuthCard } from '../../../components/auth-card';
import { safeNext } from '../../../lib/safe-next';
import { currentUser, needsSetup, serverApi } from '../../../lib/server-api';
import { SignInForm } from './sign-in-form';

export const dynamic = 'force-dynamic';

/** Why a single sign-on didn't work, in plain words (CLOUD-15). */
const SSO_ERRORS: Record<string, string> = {
  unknown_provider: 'That sign-in option isn’t available any more.',
  expired: 'That sign-in took too long or was already used. Please try again.',
  provider_error:
    'The sign-in service didn’t respond as expected. Please try again, or ask your administrator.',
  denied: 'Sign-in was cancelled.',
  no_email: 'The sign-in service didn’t share an email address, which Keepbox needs.',
  email_not_verified: 'Your email address isn’t verified with the sign-in service yet.',
  domain_not_allowed: 'Accounts with that email address can’t sign in here.',
  no_account: 'There’s no Keepbox account for you yet. Ask your administrator to create one.',
  account_exists:
    'A Keepbox account with this email already exists. Sign in with your password, then connect the account under Security settings.',
  disabled: 'This account is disabled. Ask your administrator.',
};

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (await needsSetup()) redirect('/setup');
  const params = await searchParams;
  if (await currentUser()) redirect(safeNext(params.next) ?? '/');
  const res = await serverApi('/auth/methods');
  const methods = res.ok
    ? ((await res.json()) as { providers: { slug: string; name: string }[]; directory: boolean })
    : { providers: [], directory: false };
  const code = typeof params.sso_error === 'string' ? params.sso_error : null;
  return (
    <AuthCard title="Sign in">
      <SignInForm
        providers={methods.providers}
        directory={methods.directory}
        ssoError={code ? (SSO_ERRORS[code] ?? 'Sign-in didn’t work. Please try again.') : null}
        signedOut={params.signed_out === '1'}
        next={safeNext(params.next)}
      />
    </AuthCard>
  );
}
