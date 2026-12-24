import { redirect } from 'next/navigation';

/** Like Drive or Dropbox, signing in lands you in your files. */
export default function Home() {
  redirect('/files');
}
