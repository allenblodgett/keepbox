# ADR-0007: Pluggable blob storage — local filesystem and S3-compatible

- **Status:** Accepted. Implemented in CLOUD-18 (`packages/storage`).
- **Date:** 2026-11-19
- **Planner:** CLOUD-3, CLOUD-18, CLOUD-38

## Context

Self-hosters range from a single box with a disk to installations backed by
S3-compatible stores (Ceph RGW, Garage, SeaweedFS, MinIO, AWS, Backblaze, …).
Users must be able to migrate data freely.

## Decision

- `packages/storage` defines a `BlobStore` interface: `put` (streaming,
  multipart), `get` (ranged streaming), `head`, `delete`, `list(prefix)` and an
  optional `presignGet`/`presignPut`.
- Adapters: `local` (default; atomic write via temp file + rename) and `s3`
  (AWS SDK v3, path-style toggle, custom endpoint).
- Blobs are **content-addressed or random-keyed and immutable**. A file version
  points to a blob key. "Editing" a file creates a new version and blob.
  Keys never encode user paths or names, so renames and moves are metadata-only.
- Every blob stores a SHA-256 checksum, verified on upload completion
  (CLOUD-19).
- **Storage pools** (CLOUD-38) map to adapter instances. Each file version
  records its pool, so pools can be added and migrated without rewriting
  metadata semantics.
- Downloads stream through the API by default so authorization and audit stay
  central. Presigned URLs are an opt-in optimisation with short expiry.

## Consequences

- Renames and moves are cheap, and dedup is possible.
- Garbage collection of unreferenced blobs is a worker job.
- Server-side encryption at rest is a later, adapter-level concern.

## Implementation notes (CLOUD-18)

- `BlobStore` exposes `put` (streaming, SHA-256 and size computed in flight,
  optional expected checksum/size), `get` (optionally ranged), `head`,
  idempotent `delete`, `list(prefix)` and `check()` for readiness.
- **Atomic publishing:**
  - Local writes stream to `.tmp/`, `fsync`, write a metadata sidecar, then
    `rename` into place.
  - S3 uses multipart uploads (`@aws-sdk/lib-storage`) that only become
    visible on completion and are aborted on failure.
  - On integrity failure the object is removed.
  - A blob is "published" only when the metadata row that references it
    commits.
- **Encryption metadata** (`scheme`, `keyId`) travels with every object, so
  objects written now are self-describing when client-side encryption arrives.
  `S3_SERVER_SIDE_ENCRYPTION=true` requests SSE-S3 from the provider.
- **Contract tests:** `packages/storage/src/contract.test.ts` runs one suite
  against both backends:
  - round-trip
  - 23 MiB multipart streaming
  - byte ranges
  - checksum/size mismatch
  - a source failing mid-upload (no partial object, no orphaned multipart
    parts)
  - metadata
  - missing objects
  - listing
  - key validation

  Mutation checks confirm the atomicity tests fail if writes go in place or
  failed multipart parts are kept.

- **Local S3 for development:** Garage (AGPL-3.0, actively maintained,
  single-binary), set up by `scripts/setup-garage.sh`. Other providers (AWS,
  R2, B2, MinIO) are covered in CLOUD-38.
- **Maintenance:** `S3BlobStore.abortIncompleteUploads(olderThan)` cleans up
  abandoned multipart uploads, and will run as a scheduled job (CLOUD-8).
