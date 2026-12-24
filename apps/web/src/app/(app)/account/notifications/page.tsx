import { NotificationSettings } from './notification-settings';

export const metadata = { title: 'Notifications · Keepbox' };

export default function NotificationsPage() {
  return (
    <main className="content">
      <h1>Notifications</h1>
      <NotificationSettings />
    </main>
  );
}
