# ADR-0042: macOS sync client: a menu bar app, two sync engines, one change feed

- **Status:** Accepted (in progress)
- **Date:** 2026-11-21

## Context

Allen wants a Mac desktop client like ownCloud's and Nextcloud's, minus their 2010s settings-window look:

- **Two kinds of sync, picked per synced folder in each space:**
  - _Full offline_: a real folder that holds everything, like Nextcloud's classic sync.
  - _VFS_: files appear in Finder but download only when opened, like Nextcloud's virtual files or Dropbox/OneDrive/iCloud.
- **A menu bar item, as modern Dropbox does it:**
  - folder, web, notifications and account buttons;
  - search;
  - "Your activity" and "Sharing activity";
  - a status line ("Your files are up to date").
- **A full windowed app** to add and manage accounts and sync targets.
- **Distributed as a notarized DMG** (Developer ID), not through the App Store.

The server had no way for a client to ask "what changed since I last looked?":

- The iOS File Provider polls the folders it has seen.
- The realtime channel (ADR-0026) sends hints only, by design.

A desktop client syncing a 180 000-item space needs a real change feed.

## Decision

### Server: a change journal per space

- `files.changes` records every visible change to `files.nodes`: create, rename, move, new content, trash, restore, and delete.
  - A trigger writes it, so every write path is covered: web, WebDAV, WOPI, the worker, imports and the readable-folder mirror.
  - Each row keeps the node's ancestor path at the time, so a feed for one folder sees items move out of it.
- **No missed changes.** Rows carry their transaction ID (`xid8`). The feed returns only rows from transactions older than every transaction still running (`pg_snapshot_xmin`), ordered by (transaction, sequence). A slow transaction that commits late therefore can't slip behind a cursor that has already moved past it. That is the classic gap problem with plain sequence numbers.
- **API:**
  - `GET /files/sync/tree?spaceId[&rootId][&after]`: pages through everything in scope, and returns the cursor to continue from.
  - `GET /files/sync/changes?spaceId[&rootId]&cursor`: what changed since the cursor. Each item is the node's current state, with the content's SHA-256 so clients can tell real edits from touches, or `{ id, deleted: true }`. Trashed, moved-out and no-longer-visible items all count as deleted.
- **Access:** both endpoints authorize `view` on the space or folder, and nodes are read under row-level security.
- **Retention:** the journal keeps 30 days (maintenance prunes it). An older cursor gets `410 Gone`, and the client lists the tree again.
- **Push:** clients follow `files:` realtime topics (ADR-0026) and pull the feed when hinted, so there's no tight polling.

### Mac app (`apps/macos`, macOS 26+, SwiftUI, Swift 6)

- Reuses **KeepboxCore** (now also built for macOS): sign-in, accounts, the API client, and uploads/downloads.
- **Menu bar extra:** a popover in the style of current Dropbox.
- **Main window:** accounts (add or sign out), and sync targets per account. A target is a space or a folder inside one, with its mode (Full offline or On demand), local location, pause and status. Also general settings: launch at login, bandwidth, ignored names.
- **Finder badges (learned 2026-11-21):**
  - Finder switches a Finder Sync extension straight back off when **its app also has a File Provider**. Microsoft OneDrive's is off on the test Mac for the same reason, while ownCloud's app holds only a Finder Sync extension and stays on.
  - So the badge extension ships in its own helper, `Keepbox.app/Contents/Library/Helpers/Keepbox Badges.app` (SKIP_INSTALL, id `….desktop.badges.findersync`).
  - On launch the app registers the helper with LaunchServices, then does what ownCloud's installer does: `pluginkit -a <appex>`, a 10-second wait, `pluginkit -e use -i <id>`.
  - Leftover copies of the app from builds share the extension's id and can shadow the installed one, so unregister them when testing.
  - Badges for full offline therefore come from File Provider (Apple's sync) or from the Finder Sync extension (Keepbox's own engine), depending on the drive.
- **Full offline, by drive:**
  - **This Mac's disk, or an encrypted APFS drive:** a File Provider location whose root has `contentPolicy = .downloadEagerlyAndKeepDownloaded`. Everything downloads ahead of time and is never evicted, and Finder shows its own status badges. On another drive the domain is created with `init(displayName:userInfo:volumeURL:)` (macOS 15+) after `checkDomainsCanBeStoredOnVolume(at:)`. The system picks the id, and the target is found through `userInfo`.
  - **Anywhere else** (unencrypted, HFS+ or network drives, for example a 36 TB archive disk): Keepbox's own engine (KeepboxSync) syncs the exact folder chosen. It gets the app icon, a Favorites entry and Finder Sync badges.
  - The add-target sheet says which kind a chosen place gets, and why.
- **On demand (VFS):** a File Provider extension (`NSFileProviderReplicatedExtension`), one domain per target.
  - It shares the iOS provider's item and identifier code, and uses the change feed instead of polling.
  - Finder's "Keep Downloaded" and "Remove Download" work as usual.
- **Keepbox's own engine (full offline where Apple's sync can't go):** syncs a real folder the user chooses.
  - FSEvents watches the folder, and a local SQLite state database (the system's libsqlite3, no third-party dependencies) remembers the last synced state.
  - Three-way reconciliation: local, remote and the last synced state.
  - **Conflicts:** both sides are kept, with the local copy renamed "name (conflicted copy from <Mac> <date>).ext".
  - Remote deletes go to the Mac's Trash. Local deletes go to Keepbox's trash.
  - Uploads above 8 MiB are resumable (ADR-0017).
- **Both modes report their progress** to one activity store that the menu bar shows.
- **Distribution:** Developer ID signing, hardened runtime, `notarytool`, then a DMG. An updater comes later.

### Order of work

1. Server change feed (this ADR's server part), with tests.
2. KeepboxCore on macOS; the Mac app shell: menu bar, window, accounts and sign-in.
3. On-demand targets (File Provider).
4. Full-offline targets (sync engine), with unit tests for reconciliation and conflicts.
5. Signing, notarization and DMG.

## Consequences

- Every node change writes one more small row. Bulk imports write one per item, and the journal is pruned after 30 days.
- The iOS File Provider can move to the change feed later and stop polling.
- A Developer ID Application certificate and notarization credentials are needed on the build Mac before the first DMG.
