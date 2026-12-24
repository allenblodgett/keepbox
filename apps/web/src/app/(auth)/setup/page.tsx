import { redirect } from 'next/navigation';
import { AuthCard } from '../../../components/auth-card';
import { needsSetup } from '../../../lib/server-api';
import { SetupForm } from './setup-form';

export const dynamic = 'force-dynamic';

export default async function SetupPage() {
  if (!(await needsSetup())) redirect('/sign-in');
  return (
    <AuthCard
      title="Set up your cloud"
      lede="Create the administrator account for this installation. You can add other people afterwards."
    >
      <SetupForm />
    </AuthCard>
  );
}
