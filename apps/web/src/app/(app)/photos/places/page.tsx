'use client';

import { MapPin } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api } from '../../../../lib/api';

interface Place {
  city: string | null;
  country: string | null;
  count: number;
  coverAssetId: string;
}

/** Places (CLOUD-25): where your photos were taken, from their GPS, found offline. */
export default function PlacesPage() {
  const [places, setPlaces] = useState<Place[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Place[]>('/media/places').then(setPlaces, (err: Error) => setError(err.message));
  }, []);

  return (
    <main className="explorer photos-page">
      <div className="explorer-header">
        <h1 className="page-title">Places</h1>
      </div>
      {error && <div className="alert error">{error}</div>}
      {places === null ? (
        <p className="meta">Loading…</p>
      ) : places.length === 0 ? (
        <div className="empty-state">
          <MapPin size={56} strokeWidth={1.2} />
          <h2>No places yet</h2>
          <p>
            Photos with a location (most phones record one) are grouped here by city and country.
          </p>
        </div>
      ) : (
        <ul className="card-grid" aria-label="Places">
          {places.map((p) => {
            const label = [p.city, p.country].filter(Boolean).join(', ');
            return (
              <li key={label}>
                <Link href={`/photos?place=${encodeURIComponent(label)}`} className="photo-card">
                  <span className="photo-card-cover">
                    <img
                      src={`/api/v1/media/assets/${p.coverAssetId}/rendition/thumb`}
                      alt=""
                      loading="lazy"
                    />
                  </span>
                  <span className="photo-card-text">
                    <strong>{p.city ?? p.country}</strong>
                    <small>
                      {p.city ? `${p.country} · ` : ''}
                      {p.count.toLocaleString()} {p.count === 1 ? 'item' : 'items'}
                    </small>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}
