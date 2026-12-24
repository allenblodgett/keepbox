import { WebhooksView } from './webhooks-view';

export const metadata = { title: 'Webhooks · Keepbox' };

export default function WebhooksPage() {
  return (
    <main className="content">
      <h1>Webhooks</h1>
      <WebhooksView />
    </main>
  );
}
