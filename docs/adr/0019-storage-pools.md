# ADR-0019: Storage pools and S3 providers

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-38

## Context

One installation may want more than one place to keep file contents: a fast
local disk for everyday files, a cheap bucket for a family member's photo
archive, a team's data in its own bucket for billing or compliance. Admins
should manage this from the web UI, not by editing environment variables, and
provider credentials must never be readable from a database dump.

## Decision

### Pools

`storage.pools` holds one row per pool:

- `default` is the **built-in pool**, configured by the existing `STORAGE_*` and `S3_*` environment variables. It is read-only in the UI apart from its display name.
- Every other pool is an S3-compatible bucket added under **Admin → Storage**. There are presets for Amazon S3, Cloudflare R2, Backblaze B2, MinIO, Garage and "other S3-compatible".
- Admins can also add a **folder on this server** (provider `local`, settings `{path}`, no credentials). See "Folders on the server" below. This reverses the original decision to keep local disks out of the browser (changed 2026-11-20).

Every blob already recorded its pool (`storage.blobs.storage_pool`, ADR-0007), and those columns now reference `storage.pools`:

- On `storage.blobs`, `authz.spaces`, `files.upload_sessions` and `admin.instance` the foreign key uses `ON DELETE RESTRICT`. **A pool that holds data, has spaces routed to it, or is the default can't be deleted.** The database enforces this, not just the UI.
- The table is forced-RLS and readable only in the system context.

### Folders on the server

Self-hosters often have a big disk, RAID array or NAS mount on the machine itself, and the built-in pool covers only one folder. So an admin can enter a server path under **Admin → Storage → Folder on this server**. A web session choosing server paths is the risk the original decision avoided, so `checkLocalRoot()` limits what the path can be:

- It must be absolute and already exist as a folder the server can read and write. Keepbox never creates it: the administrator creates it on the intended disk and sets its owner, which also confirms they meant that disk.
- Symlinks are resolved and the real path is stored, so every check applies to where the files actually land.
- It can't be in a system folder (`/etc`, `/usr`, `/bin`, `/proc`, `/sys`, `/dev`, `/boot`, `/System`…) or be a whole top-level folder (`/`, `/home`, `/var`, `/tmp`, `/Volumes`…).
- It can't overlap the built-in pool's folder or another local pool's.
- It must be empty, or hold only Keepbox's own data (reattaching a folder after a restore).
- `STORAGE_LOCAL_ALLOWED_ROOTS` (comma-separated) restricts it further to folders the server operator chose. Unset, any other folder is allowed.

A local pool's folder is fixed once it holds files, like a bucket. The orphan sweep only touches keys in Keepbox's own format, so nothing else in the folder could be removed anyway. In Docker, the folder must be mounted into both the api and worker containers, at the same path. Folder pools also keep every file under its real name (ADR-0041).

### Credentials

- `{accessKeyId, secretAccessKey}` is sealed with AES-256-GCM.
  - The key is derived from `APP_SECRET` with HKDF (`storage-credentials v1`).
  - The purpose string is bound as associated data.
  - The format is `v1.<iv>.<ciphertext>.<tag>`, so a future scheme can coexist.
- Only the last four characters of the access key are kept in the clear, so admins can tell keys apart.
- Secrets are write-only. The API never returns them, the edit form leaves them blank ("leave blank to keep"), and audit entries record only that a secret was rotated.
- Rotating `APP_SECRET` makes stored credentials unreadable. Opening them fails loudly, and the admin re-enters the keys.

### Connection test

`probeStore()` runs the same steps everywhere — on "Test connection", before every save, and on "Test now":

1. List the bucket.
2. Write a small object.
3. Read it back and compare.
4. Start and abort a multipart upload.
5. Delete the object.

**Nothing is saved unless every step passes.** Each step reports its time, and the first failure reports a readable reason ("AccessDenied: Invalid signature (HTTP 403)"). The last result is stored on the pool and shown on its card.

### Routing

New files in a space go to:

1. The space's own pool (`authz.spaces.storage_pool`), if it is accepting new files.
2. Otherwise the installation default (`admin.instance.default_storage_pool`), if it is accepting new files.
3. Otherwise the built-in pool.

The pool is chosen once per upload, and resumable sessions remember theirs. Reads always go to the pool the blob was written to, as recorded on the version.

As a result, **re-routing a space never moves or breaks existing files**. Old versions stay where they are, a restored version keeps its pool, and a zip can mix pools.

- **Pausing a pool** ("stop accepting new files") keeps it readable. Admins use this to drain a pool before retiring it.
- **The default pool** can't be paused.
- **A pool that holds data** keeps its bucket and endpoint. Credentials, region and flags can change, and changes are re-tested before saving. To use another bucket, add a new pool.

Routing is per space. A personal space routes a person, and a team space routes a group's shared files. Who may read a file is still decided only by the authorization engine and RLS (ADR-0015). Pools decide where bytes live, never who sees them.

### Caching and multiple processes

`StoragePools` caches one S3 client per pool:

- Every 15 s it re-reads the pool's `updated_at`, so the API and the worker pick up an edit made in the other process.
- The process that made the edit drops its cached client immediately.

### Maintenance

- Garbage collection deletes each unreferenced blob from its own pool.
- The orphan sweep walks every pool, but it only ever deletes keys in Keepbox's exact format (`blobs/xx/<uuid>`) that no ledger row references in any pool. A bucket that also holds other data, or that two pools share, is never harmed.
- An unreachable pool is skipped and retried on the next run.

### Audit

The audit log (ADR-0018) records:

- `storage.pool.created`, `storage.pool.updated` and `storage.pool.deleted`
- `storage.default.changed`
- `storage.space.routed`

## Consequences

- Moving existing data between pools (for example to retire a bucket) is not built yet. Admins pause the pool so it drains as files are replaced, and a "migrate space" background job is future work.
- An admin-supplied endpoint means the server connects to a URL an admin chose. That is acceptable because only admins can set it, but deployments that need egress control should firewall the server.
- Pools are per installation. Per-pool quotas and storage classes (for example "cold") are possible later, on the same table.
