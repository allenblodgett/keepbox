# ADR-0016: File tree, immutable versions, trash and retention

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-20

## Context

Users must be able to restore earlier versions and trashed items without
losing anything. Storage must be reclaimed safely, and the folder structure
must not be tied to how blobs are stored (ADR-0007).

## Decision

### Tree in metadata only

- Folders and files are rows in `files.nodes`. Content is referenced through
  versions.
- Renames and moves never touch blob storage.
- Moving across spaces is copy + delete, so both sides are authorized.
- Sibling names are unique, case-insensitively.
- Names are NFC-normalised, 1–255 characters, with no slashes or control
  characters.

### Immutable versions

- Each upload to an existing file adds `files.versions` row _n+1_. The number
  is assigned under a row lock, so concurrent uploads can't collide.
- Users can never update a version (no UPDATE policy).
- **Restoring** version _k_ adds a new version that references the _same
  blob_, with `restored_from_id = k`. There is no copy and no overwrite, and
  every version remains downloadable.

### Blob ledger

- `storage.blobs` records every stored object (key, size, SHA-256).
  Versions and media assets reference it with `ON DELETE RESTRICT`.
- The database itself refuses to drop a blob that anything uses. A test runs
  garbage collection with its reference check deliberately removed and shows
  no referenced blob is lost.
- The ledger is system-only under RLS.

### Upload

1. Authorize.
2. Stream to a new random key, verifying the optional SHA-256 and size.
3. In one transaction: re-authorize, record the blob, create or find the
   node, add the version, and publish `files.version.created`.

On any failure the object is deleted.

### Trash

- Trashing marks the item and its whole subtree with `trash_root_id`.
- Restoring brings back exactly that set. Items trashed separately beforehand
  stay in the trash.
- An item whose folder is still trashed restores to the space root.
- A name that's now taken becomes "name (restored)". Nothing is overwritten.
- Permanent deletion is owner-only and only from the trash. It cascades to
  the subtree's rows.

### Retention (worker `maintenance` queue, every 6 hours, single-run via BullMQ job scheduler)

- Trash is purged after `FILES_TRASH_DAYS` (30).
- Versions beyond the newest `FILES_KEEP_VERSIONS` (50) are pruned once
  older than `FILES_VERSION_DAYS` (30). The current version is never pruned.
- **Garbage collection** removes ledger rows nothing references, then their
  objects. It also removes stored objects with no ledger row at all (crash
  mid-upload). Both wait a 24-hour grace period, so in-flight uploads are
  never touched.

### Serving content

User files are served from the app's own origin, so every content response
carries:

- `Content-Security-Policy: sandbox`
- `X-Content-Type-Options: nosniff`
- `Cross-Origin-Resource-Policy: same-origin`

Responses default to `Content-Disposition: attachment`. Inline display is
allowed only for images (not SVG), video, audio, PDF and plain text.

Downloads support single byte ranges (206/416), have an ETag of the SHA-256,
and use RFC 5987 filenames.

## Consequences

- History is cheap: identical content is never stored twice by a restore.
  Cross-file deduplication by SHA-256 is possible later (CLOUD-26).
- **Quotas** (CLOUD-19) must count blobs per space, not versions, to avoid
  double-counting restores.
- **Resumable uploads** (CLOUD-19) will write through the same ledger.
- **Dev proxy:** uploads currently stream through the Next.js dev proxy. In
  production the reverse proxy routes `/api` straight to the API (ADR-0011).
