import { SpaceSettings } from './space-settings';

export const metadata = { title: 'Space settings · Keepbox' };

export default async function SpaceSettingsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <SpaceSettings spaceId={id} />;
}
