import { currentUser, serverApi } from '../../../../lib/server-api';
import { ChangePassword } from './change-password';
import { ConnectedAccounts } from './connected-accounts';
import { AccessTokens } from './access-tokens';
import { ConnectedApps } from './connected-apps';
import { SessionList } from './session-list';
import { TwoStep } from './two-step';

export const metadata = { title: 'Security · Keepbox' };

export default async function SecurityPage() {
  const user = await currentUser();
  const res = await serverApi('/auth/identities');
  const hasPassword = res.ok ? ((await res.json()) as { hasPassword: boolean }).hasPassword : true;
  return (
    <main className="content">
      <h1>Security</h1>
      <ConnectedAccounts />
      {hasPassword && <TwoStep enabled={user?.mfaEnabled ?? false} />}
      {hasPassword && <ChangePassword />}
      <SessionList />
      <ConnectedApps />
      <AccessTokens />
    </main>
  );
}
