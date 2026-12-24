'use client';

import { useState, type ImgHTMLAttributes } from 'react';

/**
 * A lazily loaded image that appears once it has fully arrived, instead of
 * being drawn in stages over its tile (slow connections, thumbnails still
 * being made, scrolling fast). Fades in unless reduced motion is on.
 */
export function FadeImg({ onLoad, ...props }: ImgHTMLAttributes<HTMLImageElement>) {
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const src = typeof props.src === 'string' ? props.src : null;
  return (
    <img
      alt=""
      loading="lazy"
      decoding="async"
      draggable={false}
      {...props}
      data-fade=""
      data-loaded={(src !== null && loadedSrc === src) || undefined}
      // Already in the browser's cache: it may have loaded before React was listening.
      ref={(img) => {
        if (img?.complete && img.naturalWidth > 0 && loadedSrc !== src) setLoadedSrc(src);
      }}
      onLoad={(e) => {
        setLoadedSrc(src);
        onLoad?.(e);
      }}
    />
  );
}
