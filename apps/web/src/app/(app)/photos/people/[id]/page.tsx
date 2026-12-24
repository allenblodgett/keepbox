import { PersonView } from './person-view';

export const metadata = { title: 'Person · Photos · Keepbox' };

export default async function PersonPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <PersonView id={id} />;
}
