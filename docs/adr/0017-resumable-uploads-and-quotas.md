# ADR-0017: Resumable uploads and storage quotas

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-19

## Context

Large files (video, RAW photo sets, backups) must survive dropped
connections, laptop sleep, browser reloads and server restarts without
starting over. Installations also need to cap how much storage each space
uses.

## Decision

### Protocol (`/api/v1/uploads`)

| Step   | Request                                                                                                                             |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Start  | `POST /uploads` `{ spaceId, parentId?, name, size, sha256?, contentType?, onConflict? }` → session with `chunkSize` and `partCount` |
| Send   | `PUT /uploads/:id/parts/:n` raw body, `Content-Length`, optional `X-Content-SHA256`                                                 |
| Resume | `GET /uploads/:id` → `received`, `nextPart`                                                                                         |
| Finish | `POST /uploads/:id/complete` (idempotent)                                                                                           |
| Cancel | `DELETE /uploads/:id`                                                                                                               |

- Parts may arrive in any order and in parallel. Re-sending a part replaces
  it, so clients simply retry on any error.
- Chunks are at least 8 MiB (S3 needs at least 5 MiB) and grow in whole MiB
  only when needed to keep 5 TiB within S3's 10,000-part limit.

### State

- Sessions and received parts live in Postgres (`files.upload_sessions` and
  `upload_parts`). RLS makes a session visible only to the user who started
  it. The bytes live in a storage-level multipart upload.
- Nothing depends on the API process, so an upload survives an API restart.

### Storage

- `BlobStore` gained `createMultipart`, `putPart`, `completeMultipart` and
  `abortMultipart`.
- **S3** uses native multipart: parts are assembled server-side and never
  re-uploaded. Completion reads the object back once to compute the
  whole-file SHA-256, which S3 can't provide. A part request whose source
  stream fails is aborted, so no part is left half-recorded.
- **Local** storage writes each part atomically and concatenates them on
  completion through the hasher, so it needs no extra read.
- Both pass the shared multipart contract tests: ordering, retry/replace,
  per-part and whole-file checksum failures, a connection dropped mid-part,
  and abort.

### Integrity

- Every part is checked against its exact expected size and, when given, its
  SHA-256.
- The assembled file is checked against the declared size and, when given,
  the whole-file SHA-256 before anything is published.
- On any mismatch nothing is published and the parts are discarded.
- The browser hashes each part with WebCrypto before sending.

### Quotas

- `authz.spaces.quota_bytes`, falling back to `DEFAULT_SPACE_QUOTA_BYTES`
  (0 = unlimited). Administrators set it with
  `PUT /api/v1/admin/spaces/:id/quota`.
- **Usage** = distinct blob bytes referenced by the space's versions (trash
  included, so restores are free), plus bytes reserved by active upload
  sessions.
- Checks run under a per-space advisory lock:
  - when a session starts (which reserves its size)
  - before a simple upload streams, when `Content-Length` is known
  - again at commit
- Over-quota requests get **507 Insufficient Storage** with a readable
  message.

### Lifecycle

- Sessions expire after 24 idle hours. Maintenance (every 6 hours) aborts
  their parts and releases their reservation.
- A session stuck in `completing` for over an hour (a crash between assembly
  and commit) is failed, and its object is removed unless the ledger
  recorded it.
- Finished sessions are deleted after 7 days.

### Web client

- Files of 16 MB or more use sessions: 3 parts in flight, up to 5 attempts
  per part with exponential backoff, and a Cancel button.
- The session ID is remembered per file (`localStorage`), so re-selecting
  the same file after a reload resumes it. Unfinished uploads are listed in
  the file browser.

## Verification

Acceptance was run live on the dev stack:

1. A 3 GiB file was sent in 384 × 8 MiB parts.
2. At 40% the client was killed mid-part, about 1 MiB into an 8 MiB part.
3. The API process was then restarted.
4. The server reported 153 complete parts and `nextPart: 154`; the partial
   part was discarded.
5. The client sent the 231 missing parts and completed.

The server's SHA-256 and the SHA-256 of the full 3 GiB download both matched
the original. No temp or multipart leftovers remained.

## Consequences

- Completing a multi-GB S3 upload takes one extra read of the object for
  hashing. If that becomes a bottleneck, it can move to a worker that
  publishes asynchronously.
- The quota usage query scans the space's versions. Cache or maintain a
  counter if spaces grow to millions of versions.
- Parallel part uploads mean the server can't hash incrementally. The
  completion-time hash is the price of retry-any-part simplicity.
