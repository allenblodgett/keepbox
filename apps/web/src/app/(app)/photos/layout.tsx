import type { ReactNode } from 'react';
import { PhotosNav } from './photos-nav';

export const metadata = { title: 'Photos · Keepbox' };

export default function PhotosLayout({ children }: { children: ReactNode }) {
  return (
    <div className="photos-section">
      <PhotosNav />
      {children}
    </div>
  );
}
