# ADR-0022: Media processing pipeline

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-23 (metadata), CLOUD-24 (previews and video)

## Context

A photo library is only as good as what it knows about each item: when and where it was taken, with what camera, which way up it goes, and what the photographer already labelled it. That information lives in EXIF, IPTC and XMP inside the file, and for RAW workflows in XMP sidecar files next to it. Videos keep it in QuickTime atoms. Reading it must never change the original, must cope with any file people upload, and must not tie up the database while it runs.

## Decision

### Tooling

**ExifTool**, via `exiftool-vendored` (MIT; the bundled ExifTool is Artistic/GPL), reads metadata from every format we care about: JPEG, HEIC, PNG, TIFF, all major RAW formats (CR2, CR3, NEF, ARW, DNG, ORF, RW2, RAF…) and video (MP4, MOV, MKV…).

- It runs as a small pool of long-lived processes (2 by default) with a 30-second per-file timeout, so one worker's resource use is bounded.
- ExifTool's built-in, **offline** reverse geocoding turns GPS into a city and country. No location data leaves the server.
- Perl is required on the host. It is present on macOS and in standard Linux images.

### Jobs

- **Upload** (`PUT /media/upload`, CLOUD-4) adds a library item directly and publishes `media.asset.created`. Media is recognised by extension as well as MIME type, because browsers upload RAW files as `application/octet-stream`. Files uploads no longer feed the library.
- **An `.xmp` sidecar uploaded to Photos** attaches to the photo with the same base name (`sidecar_blob_key`) and re-reads it through a `media.metadata.refresh` event, instead of becoming a library item itself. Uploads send sidecars last, so the photo is already there.
- **Extraction** (`media.asset.created` and `media.metadata.refresh`, on the `media` queue) copies the original, and any sidecar, out of whichever storage pool holds it into a scratch file, reads it, and deletes the copy. **Originals are never modified.**
- **The queue gained an optional `prepare` phase.** Slow, side-effect-free work runs before the job's transaction opens, so no database transaction stays open while a large video is copied or read. Redelivered events are recognised before preparing.
- **Unreadable files** are recorded (`metadata_error`) instead of retrying forever. Storage errors still retry.
- **Re-scans:** `scripts/media-rescan.ts` queues a re-read of everything not read yet (or `--all`).

### What is kept, and who owns it

| Field                                              | Owner     | On re-read                                     |
| -------------------------------------------------- | --------- | ---------------------------------------------- |
| Size (as displayed), orientation, duration, type   | Ingestion | Refreshed                                      |
| Camera, lens, ISO, aperture, shutter, focal length | Ingestion | Refreshed                                      |
| GPS, altitude, city, country, color profile        | Ingestion | Refreshed                                      |
| Capture time and time zone                         | Ingestion | Refreshed, unless someone corrected it by hand |
| Title, description, rating, tags (keywords)        | People    | Only filled while still empty                  |

- **Capture time** prefers `SubSecDateTimeOriginal`, then `DateTimeOriginal`, then QuickTime's dates (UTC by specification), then the other creation dates.
- **Time zones:** with an offset recorded, the time is stored as an exact instant and the zone is kept in `taken_tz`. Without one, it is stored as if UTC, so the wall-clock time still displays as the camera recorded it.
- **Implausible dates** (1970 defaults, years outside 1800–2200) are ignored.
- **Sidecars:** an XMP sidecar's title, description, rating, keywords, location and date win over the file's own, as Lightroom, darktable and Capture One expect.
- **Keywords:** Lightroom hierarchies contribute their leaf ("Places|Utah|Moab" becomes "Moab").
- **Everything else worth keeping** (exposure program, flash, white balance, copyright, frame rate…) goes into a small curated `metadata` JSON.

### Tests

Fixtures are generated at test time with sharp, ExifTool and ffmpeg: a tagged camera JPEG, a bare PNG, a DNG with an embedded preview, a Lightroom-style XMP sidecar, and an MP4 with creation time and GPS. No binary samples are committed. The worker tests run real uploads through ingest and extraction end to end.

### Previews and video (CLOUD-24)

After an asset's first metadata read, a `media.derivatives.requested` event goes to a separate **`previews` queue**, so slow video work never delays metadata or ingest.

**Renditions** (`media.derivatives`, one per asset and kind):

| Kind      | What                                                         | Format           |
| --------- | ------------------------------------------------------------ | ---------------- |
| `thumb`   | Grid thumbnail, fit within 512×512                           | WebP, quality 75 |
| `preview` | Full-screen viewing, fit within 2048×2048                    | WebP, quality 82 |
| `poster`  | Video still, fit within 1280×1280                            | WebP, quality 80 |
| `video`   | Playable copy, only when the original won't play in browsers | MP4, H.264/AAC   |

**Decoding photos:**

- **RAW:** the camera's largest embedded JPEG (JpgFromRaw, then PreviewImage, then ThumbnailImage) is full-size and already processed. The original's orientation is applied to it.
- **HEIC/HEIF:** sharp's prebuilt libvips can't decode HEVC, so ffmpeg is tried, then the file's embedded thumbnail.
- **Everything else:** sharp, auto-rotated from EXIF.

**Video:** a poster frame is taken about one second in. The original is left alone when it's H.264, VP8, VP9 or AV1 (with AAC, MP3, Opus or Vorbis audio) in MP4 or WebM.

- **Browser-friendly codecs in another container**, such as H.264 in an iPhone `.mov`, are only re-packaged (`-c copy`, fast start).
- **Anything else** is transcoded to H.264/AAC at most 1080p (`veryfast`, CRF 23).
- **Videos longer than 3 hours** get a poster but no playable copy, so they can only be downloaded.

**Bounded resources:**

- **Concurrency:** one `previews` job per worker process, and two `media` jobs.
- **sharp:** one image at a time, cache off, 200-megapixel input limit against decompression bombs.
- **ffmpeg:** two threads, with a hard wall-clock timeout (3× the video's length, at least 5 minutes). It is killed, not just signalled to stop.
- **ExifTool:** one process for preview extraction.
- **Scratch space:** each job uses its own directory, deleted afterwards whatever happens.

**Storage and caching:**

- Renditions are written to the original's storage pool in `prepare` and recorded in `handle`. If the transaction fails, the objects are orphans that the garbage collector's sweep removes.
- Replaced or deleted renditions become unreferenced blobs, which garbage collection reclaims; its candidate query now checks `media.derivatives`.
- Renditions don't count against quotas.
- **Recipes are versioned:** bumping a version makes the job re-render that kind. `scripts/media-rescan.ts --previews [--all]` queues the work.
- **Serving:** `GET /media/assets/:id/rendition/:kind` serves a rendition with the same sandbox and range support as originals. The timeline reports which renditions exist with a short content hash, and a URL that carries the hash (`?v=`) is cached for a year (`immutable`), because new renderings get new hashes.

**Retry behaviour:**

- Transient failures (storage, disk, process) retry with backoff (4 attempts, starting at 15 seconds) and then dead-letter.
- Files nothing can decode are recorded in `derivatives_error` once, and not retried.
- A job finds current renditions and skips the work, so redeliveries and re-requests cost nothing.

## Consequences

- The worker host needs Perl, the `exiftool-vendored` binaries, ffmpeg/ffprobe (with libx264) and sharp's prebuilt libvips. This will be documented for deployment.
- HEIC previews depend on the host ffmpeg's HEIF support. Without it, iPhone photos get their small embedded thumbnail as a preview.
- Copying a large video to scratch space costs disk I/O. The media queue's concurrency bounds it, and CLOUD-24 reuses the same scratch copy for posters and transcodes.
- Corrections made outside Keepbox (editing the sidecar in Lightroom and re-uploading it) flow in automatically. Corrections made in Keepbox are never overwritten by a re-read.
