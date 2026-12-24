# ADR-0021: The media library model

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-22 (part of CLOUD-4)

## Context

Keepbox needs a first-class photo and video library, not a gallery view of folders. People organize photos differently from files: by date, album, favorite and tag. One photo can belong to many albums, and an album shouldn't break when someone tidies a folder.

## Decision

### Assets are their own records

- **Photos is its own app, with one library per space.** Every personal and team space has one. Photos and videos get into a library only by being **uploaded in Photos** (`PUT /media/upload`, upload button or drag and drop). **Files does not feed Photos:** a picture saved in Files stays a file, as with Immich beside a file server (Allen's decision, 2026-11-19). An explicit "add to Photos" from Files may come later.
- **Assets point at stored content.** An asset references its original blob directly and counts against the space's quota, like Files. `source_version_id` remains only for a future explicit import from Files. **Undated pictures** sort by the file's modified time from the uploading device (`file_modified_at`), then by upload time.
- **One asset per content.** A partial unique index on `(space_id, sha256)` covers live assets, so re-uploads, copies in other folders and restored versions don't duplicate the library. Uploading the same picture again is recognised and nothing new is stored.
- **User-owned metadata never comes from ingestion:** title, description, a 0–5 star rating, archived (hidden from the timeline but kept in albums and search), and trashed.
- **Timeline order** uses a stored generated column, `sort_at = coalesce(taken_at, created_at)`. The partial index `(space_id, sort_at desc, id desc)` gives keyset pagination: the cursor is `(sort_at, id)`, so scrolling stays fast however large the library.

### Organizing

- **Albums** belong to a space and hold assets from that same library, in manual order (`position`) with an optional cover. **Deleting an album never deletes its photos.** An album can't reach into another space's library, so sharing an album never exposes someone else's content.
- **Collections** group albums (for example "Trips"). Deleting a collection leaves its albums ungrouped.
- **Tags** are per space and shared by everyone who can edit there. They are case-insensitively unique.
- **Favorites are per person.** My hearts don't change yours, even in a shared team space.

### Who can do what

The authorization engine (ADR-0015) and row-level security apply as for files:

| Action                             | Needs                           |
| ---------------------------------- | ------------------------------- |
| See, download, favorite            | Viewer in the space, or a grant |
| Edit metadata, tags, albums; trash | Editor in the space             |
| Delete for good                    | Owner of the space              |
| See a shared album                 | A grant on the album (viewer)   |

- **Album sharing:** an album shared with someone shows them that album's photos and nothing else from the library. The existing `media.asset_in_shared_album` rule handles this.
- **Fast policies:** the asset and album policies use the per-query helpers (`my_space_ids` and `my_granted_ids`), like the file tree, so permission checks aren't evaluated per row.

### Lifecycle

The library trash is separate from the file trash. It is emptied after the same retention period (`FILES_TRASH_DAYS`) by the maintenance job, and originals are reclaimed by garbage collection once no file version uses them either.

## Consequences

- **Photos and Files are separate.** Deleting a picture in one never touches the other, and the same picture kept in both is stored once per place it's kept (blobs aren't shared across the two).
- **Albums are per library.** A cross-library "shared family album" is a team space, not an album spanning spaces.
- **Built on this model:**
  - Metadata extraction (CLOUD-23) fills `taken_at`, dimensions, camera and location.
  - Thumbnails (CLOUD-24) add derived images per asset.
  - The gallery (CLOUD-25) uses `timeline` and `months`.
  - Import and sharing (CLOUD-26) rely on the content-hash identity.
