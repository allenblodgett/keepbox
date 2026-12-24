# ADR-0041: Folder pools keep files under their real names

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-38 (storage pools)

## Context

Keepbox stores every version of a file as an immutable object with a random key (ADR-0007), and keeps names, folders, versions and sharing in the database. That suits S3, which has no rename: renaming a folder of 10,000 photos is one database update instead of 10,000 copies.

On a folder on the server (the built-in pool when `STORAGE_DRIVER=local`, and pools added under Admin → Storage → Folder on this server), the same layout makes the folder unreadable: `blobs/40/400104f3-…` tells nobody anything, and without the database the files can't be found. Self-hosters expect to be able to look in the folder, back it up with ordinary tools and recover files without Keepbox. Speed doesn't decide this either way on a local disk.

## Decision

**Folder pools keep a readable copy of every live file; S3 pools stay as they are.**

```
<folder>/.keepbox/                 Keepbox's own data: every version, thumbnails, uploads in progress
<folder>/<space>/Files/…          the space's files and folders, under their real names
<folder>/<space>/Photos/YYYY/MM/  the space's photo library, by date taken
```

- **The stored versions remain the source of truth.** Objects move into `.keepbox/` (folders in the older layout are moved on first use, a rename on the same disk). Everything else in this ADR is a view of them.
- **Each readable file is a hard link** to its current version. It takes no extra space, and keeping the copy up to date is all renames and links. On a disk without hard links (some network mounts), a read-only copy is made instead.
- **Stored data is read-only** (mode 0444). A version never changes after it's written, so nothing can edit one behind Keepbox's back through its readable link. Editors that save by writing a new file and renaming it replace the link and leave the version alone.
- **One way, Keepbox → disk.** The copy shows live files only (not the trash or older versions). Keepbox never removes or overwrites anything it didn't put there: what it placed is recorded per space in `.keepbox/mirror/<space>.json` with each file's inode, and anything else in the way is left alone and reported. Changes made directly in the folder are not picked up; importing them (a scanner, like Nextcloud's `occ files:scan`) is a later step.
- **Kept up to date by the worker.** Statement-level triggers on files, library items and spaces add the space to `storage.mirror_dirty` (one row per space, however many rows changed). The worker catches up every 2 seconds, after a 1-second settle, so a burst of changes is handled once. Each pass rebuilds the space's expected layout from the database and compares it with the index, so a missed change or a crash heals on the next pass. Every space gets a full pass at worker start-up and every 6 hours.
- **Names.** A space's folder is its name, made unique among spaces (the oldest keeps the plain name). Names that clash ignoring case get " (2)", because macOS and Windows disks can't hold both. A renamed space's folder is renamed in one step.
- A space whose files are spread over several pools shows each pool's files in that pool's folder.

## Consequences

- The folder makes sense on its own: copy it, back it up, or open it after a disaster.
- Renaming a big folder means relinking its files on disk, done by the worker in the background (metadata-only operations, no data copied).
- People who edit files directly in the folder won't see those changes in Keepbox until the scanner exists. The files are read-only to discourage it.
- S3 pools are unchanged, so moving between disk and S3 is still a matter of routing.
