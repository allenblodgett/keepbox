# ADR-0034: Unzipping on the server, built in

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-51

## Context

People upload zip archives (photo sets, project exports) and want the files, not the archive. ownCloud and Nextcloud need an extra app for this; Dropbox extracts only archives under a size limit. Extracting in the browser or the app would mean downloading the archive and uploading every file again. Extracting on the server streams from storage to storage.

## Decision

- **"Extract here"** on a `.zip` in Files (`POST /files/{id}/extract`) creates a job. Extraction needs download rights on the archive and upload rights beside it. The contents go into a new folder named after the archive ("Photos.zip" → "Photos", or "Photos (2)" if taken).
- **The worker extracts** (`ingest` queue) with yauzl 3.4.0 (MIT, the author of yazl, already used for downloads):
  - The archive is read **from storage in byte ranges**, never whole, so **there is no size limit beyond the space's quota**. ZIP64 is supported.
  - Each file is written **as the person who asked**, through the normal upload path, so permissions, quota, versions, activity, notifications and realtime updates all apply.
  - The work runs outside any long database transaction. A retry after a crash resumes after the last finished entry. The exact archive version is pinned when the job is created.
- **Checks before writing anything** (a first pass over the table of contents):
  - password-protected entries: refused, with a clear message;
  - **zip bombs**: an entry over 100 MB expanding more than 1,000× is refused;
  - more than 250,000 entries: refused;
  - the total unpacked size must fit in the remaining quota.
- **Safety while writing:**
  - paths that escape (`../`, absolute paths) are refused by the zip reader, and the job fails without writing anything outside its folder;
  - names are validated like any file name, symlinks are skipped, and clutter (`__MACOSX`, `.DS_Store`, `Thumbs.db`, `desktop.ini`) is left out and counted;
  - duplicate names inside an archive get free names.
- **Progress and cancel.** Progress (items and bytes) is recorded about twice a second. The tray in Files polls it, shows a bar, stops on request (what's extracted stays), and opens the new folder when done. Extracted items appear live through the realtime channel (ADR-0026). Jobs from the last hour come back after a reload. Apps use the same endpoints.

## Consequences

- Other formats (tar, 7z, rar) aren't extracted yet. Zip covers most cases; tar.gz would follow the same pattern.
- An extraction can't be undone in one step; the new folder can be moved to the trash.
- Unzipping counts towards the quota as new files (blobs aren't shared with the archive).
