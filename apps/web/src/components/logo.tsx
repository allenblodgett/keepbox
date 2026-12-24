import { useId } from 'react';

/**
 * The Keepbox mark, drawn in the current text color: a box whose lid tips open
 * on its hinge. Photos adds a lens to the box's front. The app icons put the
 * same mark on a teal tile (docs/brand/make-icons.mjs draws them all).
 */
const VIEW = { x: 8.6, y: 11.5, w: 44.7, h: 40.5 };

export function LogoMark({
  size = 20,
  app = 'files',
}: {
  size?: number;
  app?: 'files' | 'photos';
}) {
  const id = useId();
  const photos = app === 'photos';
  return (
    <svg
      width={Math.round((size * VIEW.w) / VIEW.h)}
      height={size}
      viewBox={`${VIEW.x} ${VIEW.y} ${VIEW.w} ${VIEW.h}`}
      aria-hidden="true"
      focusable="false"
    >
      {photos && (
        <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">
          <rect width="64" height="64" fill="#fff" />
          <circle cx="32" cy="41" r="6.5" fill="#000" />
        </mask>
      )}
      <g fill="currentColor" mask={photos ? `url(#${id})` : undefined}>
        <rect x="10" y="19" width="44" height="8" rx="2.5" transform="rotate(-10 10 27)" />
        <rect x="13" y="30" width="38" height="22" rx="3" />
      </g>
      {photos && <circle cx="32" cy="41" r="3.2" fill="currentColor" />}
    </svg>
  );
}
