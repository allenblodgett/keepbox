export interface MediaAsset {
  id: string;
  spaceId: string;
  kind: 'photo' | 'video';
  mimeType: string;
  originalName: string | null;
  title: string | null;
  takenAt: string | null;
  sortAt: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  rating: number;
  favorite: boolean;
  archived: boolean;
  renditions: Partial<Record<'thumb' | 'preview' | 'poster' | 'video', string>>;
}

export interface MediaDetail extends MediaAsset {
  description: string | null;
  sizeBytes: number;
  createdAt: string;
  trashedAt: string | null;
  role: 'viewer' | 'commenter' | 'editor' | 'owner';
  takenTz: string | null;
  camera: {
    make: string | null;
    model: string | null;
    lens: string | null;
    iso: number | null;
    fNumber: number | null;
    exposureTime: string | null;
    focalLength: number | null;
  };
  location: {
    latitude: number | null;
    longitude: number | null;
    altitude: number | null;
    city: string | null;
    country: string | null;
  } | null;
  colorProfile: string | null;
  details: Record<string, unknown>;
  metadataStatus: 'pending' | 'read' | 'unreadable';
  tags: { id: string; name: string }[];
  albums: { id: string; title: string }[];
  source: { nodeId: string; name: string; spaceId: string; parentId: string | null } | null;
}

export interface Album {
  id: string;
  spaceId: string;
  title: string;
  description: string | null;
  collectionId: string | null;
  coverAssetId: string | null;
  count: number;
  firstAt: string | null;
  lastAt: string | null;
  updatedAt: string;
  /** Someone else's album, shared with you (CLOUD-26). */
  sharedWithMe?: boolean;
  /** Shared with people outside the library, or by a link. */
  sharedOut?: boolean;
}

/** What a timeline shows: the filters behind it. */
export interface TimelineFilter {
  spaceId?: string | undefined;
  kind?: 'photo' | 'video' | undefined;
  favorites?: boolean | undefined;
  archived?: boolean | undefined;
  trashed?: boolean | undefined;
  q?: string | undefined;
  place?: string | undefined;
  tagId?: string | undefined;
  personId?: string | undefined;
}

const BROWSER_IMAGE = /^image\/(jpeg|png|gif|webp|avif)$/;

/** URL of a rendition, pinned to its content hash so the browser can cache it forever. */
export const renditionUrl = (a: MediaAsset, kind: 'thumb' | 'preview' | 'poster' | 'video') =>
  a.renditions[kind]
    ? `/api/v1/media/assets/${a.id}/rendition/${kind}?v=${a.renditions[kind]}`
    : null;

export const originalUrl = (a: Pick<MediaAsset, 'id'>, inline = false) =>
  `/api/v1/media/assets/${a.id}/original${inline ? '?inline=true' : ''}`;

/** Best grid image: the thumbnail, else (for formats browsers show) the original. */
export const thumbSrc = (a: MediaAsset) =>
  renditionUrl(a, 'thumb') ??
  (a.kind === 'photo' && BROWSER_IMAGE.test(a.mimeType) ? originalUrl(a, true) : null);

/** Best full-screen image: the preview, then thumbnail, else the original if browsers can show it. */
export const viewSrc = (a: MediaAsset) =>
  renditionUrl(a, 'preview') ??
  (a.kind === 'photo' && BROWSER_IMAGE.test(a.mimeType)
    ? originalUrl(a, true)
    : renditionUrl(a, 'thumb'));

/** Playable video: the browser-friendly copy if one was made, else the original. */
export const videoSrc = (a: MediaAsset) => renditionUrl(a, 'video') ?? originalUrl(a, true);

export const aspect = (a: Pick<MediaAsset, 'width' | 'height'>) =>
  a.width && a.height ? Math.min(Math.max(a.width / a.height, 0.4), 3) : 1.5;

export function filterQuery(f: TimelineFilter) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(f))
    if (v !== undefined && v !== '' && v !== false) qs.set(k, String(v));
  return qs;
}

export const formatDuration = (ms: number | null) => {
  if (!ms) return '';
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** A person in a library (CLOUD-44). */
export interface Person {
  id: string;
  name: string | null;
  hidden: boolean;
  faceCount: number;
  photoCount: number;
  coverFaceId: string | null;
}

/** A face found in a picture, with who it is (if known). */
export interface Face {
  id: string;
  box: { x: number; y: number; w: number; h: number };
  personId: string | null;
  personName: string | null;
  locked: boolean;
}

export interface FaceSettings {
  allowed: boolean;
  enabled: boolean;
  canChange: boolean;
  canEdit: boolean;
  scanned: number;
  total: number;
}

export type FaceSuggestion =
  | {
      kind: 'face';
      faceId: string;
      assetId: string;
      person: { id: string; name: string; coverFaceId: string | null };
      score: number;
    }
  | {
      kind: 'person';
      fromPersonId: string;
      fromCoverFaceId: string | null;
      fromFaceCount: number;
      person: { id: string; name: string; coverFaceId: string | null };
      score: number;
    };

export const faceUrl = (faceId: string, size = 160) =>
  `/api/v1/media/faces/${faceId}/crop?size=${size}`;
