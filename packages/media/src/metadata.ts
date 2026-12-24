import { ExifDateTime, ExifTool, type Tags } from 'exiftool-vendored';

/** What Keepbox keeps from a photo or video's embedded metadata (CLOUD-23). */
export interface ExtractedMetadata {
  mimeType: string | null;
  kind: 'photo' | 'video' | null;
  takenAt: Date | null;
  /** UTC offset like "-06:00" when the camera (or GPS) told us; null when unknown. */
  takenTz: string | null;
  /** As displayed: already swapped for portrait orientations and rotated video. */
  width: number | null;
  height: number | null;
  orientation: number | null;
  durationMs: number | null;
  cameraMake: string | null;
  cameraModel: string | null;
  lensModel: string | null;
  iso: number | null;
  fNumber: number | null;
  exposureTime: string | null;
  focalLength: number | null;
  latitude: number | null;
  longitude: number | null;
  altitude: number | null;
  city: string | null;
  country: string | null;
  colorProfile: string | null;
  // Embedded descriptive metadata. Used only to fill empty user fields.
  title: string | null;
  description: string | null;
  rating: number | null;
  keywords: string[];
  /** A small curated set of everything else worth keeping. */
  extra: Record<string, unknown>;
}

/** Camera RAW and other formats browsers often upload without a useful MIME type. */
export const MEDIA_EXTENSIONS: Record<string, 'photo' | 'video'> = {
  // RAW
  '3fr': 'photo',
  arw: 'photo',
  cr2: 'photo',
  cr3: 'photo',
  crw: 'photo',
  dng: 'photo',
  erf: 'photo',
  fff: 'photo',
  iiq: 'photo',
  k25: 'photo',
  kdc: 'photo',
  mef: 'photo',
  mos: 'photo',
  mrw: 'photo',
  nef: 'photo',
  nrw: 'photo',
  orf: 'photo',
  pef: 'photo',
  raf: 'photo',
  raw: 'photo',
  rw2: 'photo',
  rwl: 'photo',
  sr2: 'photo',
  srf: 'photo',
  srw: 'photo',
  x3f: 'photo',
  // Other stills
  heic: 'photo',
  heif: 'photo',
  avif: 'photo',
  jxl: 'photo',
  jpg: 'photo',
  jpeg: 'photo',
  png: 'photo',
  gif: 'photo',
  webp: 'photo',
  tif: 'photo',
  tiff: 'photo',
  bmp: 'photo',
  // Video
  mov: 'video',
  mp4: 'video',
  m4v: 'video',
  '3gp': 'video',
  avi: 'video',
  mkv: 'video',
  mts: 'video',
  m2ts: 'video',
  webm: 'video',
  wmv: 'video',
  mpg: 'video',
  mpeg: 'video',
};

/** Photo or video, from the MIME type, else the file extension (RAW often arrives as octet-stream). */
export function mediaKind(mimeType: string | null, name: string | null): 'photo' | 'video' | null {
  if (mimeType?.startsWith('image/')) return 'photo';
  if (mimeType?.startsWith('video/')) return 'video';
  const ext = name?.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  return ext ? (MEDIA_EXTENSIONS[ext] ?? null) : null;
}

const str = (v: unknown): string | null => {
  if (typeof v === 'number') return String(v);
  if (typeof v !== 'string') return null;
  const s = v.replace(/\0/g, '').trim();
  return s && s.toLowerCase() !== 'unknown' ? s.slice(0, 500) : null;
};

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number.parseFloat(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};

const first = <T>(...values: (T | null | undefined)[]): T | null => {
  for (const v of values) if (v !== null && v !== undefined) return v;
  return null;
};

function offset(minutes: number) {
  const sign = minutes < 0 ? '-' : '+';
  const m = Math.abs(minutes);
  return `${sign}${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * The moment a photo was taken. EXIF dates are wall-clock times; with an
 * offset (OffsetTimeOriginal, QuickTime's UTC dates, or a GPS-inferred zone)
 * they become exact instants. Without one they are stored as if UTC, so the
 * wall-clock time still displays as the camera recorded it.
 */
function captureTime(t: Tags): { at: Date; tz: string | null } | null {
  const candidates = [
    t.SubSecDateTimeOriginal,
    t.DateTimeOriginal,
    // QuickTime/iPhone video: CreationDate carries a zone; CreateDate is UTC per spec.
    (t as Record<string, unknown>).CreationDate,
    t.SubSecCreateDate,
    t.CreateDate,
    t.MediaCreateDate,
    (t as Record<string, unknown>).DateCreated,
    t.GPSDateTime,
  ];
  for (const c of candidates) {
    if (!(c instanceof ExifDateTime)) continue;
    const { year, month, day, hour, minute, second, millisecond = 0, tzoffsetMinutes } = c;
    if (year < 1800 || year > 2200 || (year === 1970 && month === 1 && day === 1)) continue; // junk/defaults
    const wall = Date.UTC(year, month - 1, day, hour, minute, second, millisecond ?? 0);
    const known = typeof tzoffsetMinutes === 'number' && Number.isFinite(tzoffsetMinutes);
    return {
      at: new Date(wall - (known ? tzoffsetMinutes : 0) * 60_000),
      tz: known ? offset(tzoffsetMinutes) : null,
    };
  }
  return null;
}

function keywords(t: Tags): string[] {
  const raw = [
    (t as Record<string, unknown>).Keywords,
    (t as Record<string, unknown>).Subject,
    (t as Record<string, unknown>).HierarchicalSubject,
  ];
  const out = new Map<string, string>();
  for (const r of raw) {
    const list = Array.isArray(r) ? r : typeof r === 'string' ? r.split(/[,;]/) : [];
    for (const k of list) {
      // Lightroom hierarchies ("Places|Colorado|Boulder") contribute their leaf.
      const leaf = String(k).split('|').at(-1)?.trim();
      if (leaf && leaf.length <= 50) out.set(leaf.toLowerCase(), leaf);
    }
  }
  return [...out.values()].slice(0, 50);
}

/** Maps ExifTool's tags to Keepbox's fields. Pure: unit-tested with fixtures. */
export function mapTags(t: Tags): ExtractedMetadata {
  const r = t as Record<string, unknown>;
  const mimeType = str(t.MIMEType);
  const kind = mimeType?.startsWith('video/')
    ? 'video'
    : mimeType?.startsWith('image/')
      ? 'photo'
      : null;
  const orientation = num(t.Orientation);
  const rotation = num(r.Rotation);
  let width = first(num(t.ImageWidth), num(r.ExifImageWidth), num(r.SourceImageWidth));
  let height = first(num(t.ImageHeight), num(r.ExifImageHeight), num(r.SourceImageHeight));
  const sideways =
    (orientation !== null && orientation >= 5 && orientation <= 8) ||
    rotation === 90 ||
    rotation === 270;
  if (sideways && width !== null && height !== null) [width, height] = [height, width];

  let latitude = num(t.GPSLatitude);
  let longitude = num(t.GPSLongitude);
  if (
    latitude !== null &&
    typeof t.GPSLatitudeRef === 'string' &&
    /^s/i.test(t.GPSLatitudeRef) &&
    latitude > 0
  )
    latitude = -latitude;
  if (
    longitude !== null &&
    typeof t.GPSLongitudeRef === 'string' &&
    /^w/i.test(t.GPSLongitudeRef) &&
    longitude > 0
  )
    longitude = -longitude;
  const validGps =
    latitude !== null &&
    longitude !== null &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180 &&
    !(latitude === 0 && longitude === 0);

  const exposure = r.ExposureTime;
  const exposureTime =
    typeof exposure === 'number'
      ? exposure >= 1 || exposure <= 0
        ? `${exposure}`
        : `1/${Math.round(1 / exposure)}`
      : str(exposure);
  const durationSec = num(r.Duration);
  const rating = num(r.Rating);
  const taken = captureTime(t);

  const extra: Record<string, unknown> = {};
  for (const key of [
    'FileType',
    'Software',
    'Artist',
    'Copyright',
    'ExposureProgram',
    'ExposureCompensation',
    'MeteringMode',
    'Flash',
    'WhiteBalance',
    'FocalLengthIn35mmFormat',
    'LensInfo',
    'BitsPerSample',
    'ColorSpace',
    'VideoFrameRate',
    'CompressorID',
    'AudioFormat',
    'AvgBitrate',
    'HDRHeadroom',
    'Megapixels',
    'State',
    'Sub-location',
    'Location',
    'Creator',
    'Credit',
    'Label',
  ]) {
    const v = r[key];
    if (v !== undefined && v !== null && v !== '')
      extra[key] =
        typeof v !== 'object'
          ? v
          : 'rawValue' in v
            ? v.rawValue // ExifTool dates and structured values
            : JSON.parse(JSON.stringify(v));
  }

  return {
    mimeType,
    kind,
    takenAt: taken?.at ?? null,
    takenTz: taken?.tz ?? null,
    width: width !== null && width > 0 ? Math.round(width) : null,
    height: height !== null && height > 0 ? Math.round(height) : null,
    orientation: orientation !== null && orientation >= 1 && orientation <= 8 ? orientation : null,
    durationMs: durationSec !== null && durationSec > 0 ? Math.round(durationSec * 1000) : null,
    cameraMake: str(t.Make),
    cameraModel: str(t.Model),
    lensModel: first(str(r.LensModel), str(r.LensID), str(r.Lens)),
    iso: first(num(t.ISO), num(r.ISOSpeed), num(r.RecommendedExposureIndex)),
    fNumber: first(num(t.FNumber), num(r.Aperture)),
    exposureTime,
    focalLength: num(r.FocalLength),
    latitude: validGps ? latitude : null,
    longitude: validGps ? longitude : null,
    altitude: validGps ? num(t.GPSAltitude) : null,
    city: first(
      str(r.City),
      str(r['XMP-photoshop:City']),
      validGps ? str(r.GeolocationCity) : null,
    ),
    country: first(
      str(r.Country),
      str(r['Country-PrimaryLocationName']),
      validGps ? str(r.GeolocationCountry) : null,
    ),
    colorProfile: first(str(r.ProfileDescription), str(r.ICCProfileName)),
    title: first(str(r.Title), str(r.ObjectName), str(r.Headline)),
    description: first(str(r.Description), str(r.ImageDescription), str(r['Caption-Abstract'])),
    rating: rating !== null && rating >= 1 && rating <= 5 ? Math.round(rating) : null,
    keywords: keywords(t),
    extra,
  };
}

/**
 * Overlays an XMP sidecar (Lightroom, darktable, Capture One write these next
 * to RAW files) on what the file itself says: the sidecar holds the
 * photographer's edits, so its descriptive fields and corrected dates win.
 */
export function mergeSidecar(
  base: ExtractedMetadata,
  sidecar: ExtractedMetadata,
): ExtractedMetadata {
  return {
    ...base,
    takenAt: sidecar.takenAt ?? base.takenAt,
    takenTz: sidecar.takenAt ? sidecar.takenTz : base.takenTz,
    latitude: sidecar.latitude ?? base.latitude,
    longitude: sidecar.latitude !== null ? sidecar.longitude : base.longitude,
    altitude: sidecar.latitude !== null ? sidecar.altitude : base.altitude,
    city: sidecar.city ?? base.city,
    country: sidecar.country ?? base.country,
    title: sidecar.title ?? base.title,
    description: sidecar.description ?? base.description,
    rating: sidecar.rating ?? base.rating,
    keywords: sidecar.keywords.length ? sidecar.keywords : base.keywords,
    extra: { ...base.extra, sidecar: true },
  };
}

/**
 * Reads metadata with ExifTool (bundled by exiftool-vendored). A small pool
 * of long-lived ExifTool processes, with a per-file timeout, bounds what one
 * worker can use. Originals are only ever read.
 */
export class MetadataReader {
  readonly #exiftool: ExifTool;

  constructor(options: { maxProcs?: number; timeoutMs?: number } = {}) {
    this.#exiftool = new ExifTool({
      maxProcs: options.maxProcs ?? 2,
      taskTimeoutMillis: options.timeoutMs ?? 30_000,
      // Videos: QuickTime dates are UTC by specification.
      defaultVideosToUTC: true,
      // ExifTool's built-in, offline reverse geocoding: GPS → nearest city and
      // country, with no lookup service involved.
      geolocation: true,
    });
  }

  async read(path: string): Promise<ExtractedMetadata> {
    return mapTags(await this.#exiftool.read(path));
  }

  async close() {
    await this.#exiftool.end();
  }
}
