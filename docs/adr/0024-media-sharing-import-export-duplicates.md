# ADR-0024: Album sharing, import, export and duplicates

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-26

## Context

A photo library has to get pictures in (often thousands at once, often already sitting in Files), get them out again (one album for a friend, or everything when leaving), share albums safely, and cope with the same picture being kept several times. The acceptance criteria were idempotent re-import and private-by-default sharing.

## Decision

**Sharing is private by default, and always goes through grants.**

- A new album has no grants and no links. It is shared with people or groups (Can view / Can edit), or by a public link.
- An album link is a `sharing.links` row with resource type `media.album` and view scope only. It has an optional password and expiry, is audited, and is turned off instantly.
- Its only access is a viewer grant on the album. Row-level security (`asset_in_shared_album`, `effective_role`) therefore limits it to that album and its current items: no other picture in the library, even by id, and nothing in the trash.
- `MediaLibrary` takes a `Viewer` (a user id or `{ linkId }`) for the few read paths links use. Visitors see no library ids, ratings or owners. Public link zips hold originals only.

**Import is idempotent by content.**

- The library keeps one copy of each content hash per library.
- Folder uploads reuse albums with the same title (any case), and adding an item already in an album does nothing. So re-importing the same folders changes nothing.
- "Add to Photos" from Files is an explicit action, consistent with Photos being standalone (ADR-0021). It references the file's stored blob (`source_version_id`) instead of copying it, so it's instant and uses no extra space.
- Blobs are reclaimed only when no file version, library item, rendition or sidecar still uses them. Quota counts a shared blob once per space.
- XMP sidecars beside a picture are attached; other files are left out and counted.

**Export keeps people's work portable.**

- Downloads of an album, a selection or a whole library carry the originals, untouched.
- Next to each original goes an XMP sidecar, named the Adobe way, holding what was added in Keepbox:
  - title and caption (`dc:title`, `dc:description`)
  - rating (`xmp:Rating`)
  - tags (`dc:subject`)
  - named people (`Iptc4xmpExt:PersonInImage`)
- A library export is laid out by year and month, with `albums.json`.
- Same-named files are made unique before sidecars are named, so each sidecar matches its picture.
- Selections are sent as a form POST, so the browser streams the zip to disk.

**Near-duplicates use a perceptual fingerprint.**

- Each item gets a 64-bit dHash of its thumbnail, computed while previews are made. Older items are backfilled on request.
- Pictures within 6 bits are grouped, using byte buckets (pigeonhole) and star-shaped groups (no chaining).
- Each group suggests keeping the best version: most pixels, then largest file, then highest rating. The rest go to the trash, which is recoverable. "Not duplicates" is stored per pair and never suggested again.

## Consequences

- Exact duplicates are prevented on the way in; near-duplicates are surfaced for a person to decide. Nothing is deleted automatically.
- Album links don't offer "add photos" (collaborative albums). That would need an upload scope for albums and moderation; it can come later.
- Exports include GPS and other camera metadata in the originals. Stripping location from shared or exported copies is a possible future option.
- Fixed while building this: storage cleanup didn't know about XMP sidecars attached to library items and would have deleted them after the grace period.
