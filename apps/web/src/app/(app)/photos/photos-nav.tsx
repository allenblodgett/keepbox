'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const TABS = [
  { href: '/photos', label: 'Timeline' },
  { href: '/photos/people', label: 'People' },
  { href: '/photos/albums', label: 'Albums' },
  { href: '/photos/places', label: 'Places' },
  { href: '/photos/favorites', label: 'Favorites' },
  { href: '/photos/archive', label: 'Archive' },
  { href: '/photos/duplicates', label: 'Duplicates' },
  { href: '/photos/trash', label: 'Trash' },
] as const;

/** The Photos section's tabs (CLOUD-25). */
export function PhotosNav() {
  const pathname = usePathname();
  const active = (href: string) =>
    href === '/photos' ? pathname === '/photos' : pathname.startsWith(href);
  return (
    <nav className="photos-tabs" aria-label="Photos">
      {TABS.map((t) => (
        <Link
          key={t.href}
          href={t.href}
          className="photos-tab"
          {...(active(t.href) && { 'aria-current': 'page' as const })}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
