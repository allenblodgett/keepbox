# ADR-0029: Activity feed recorded by database triggers

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-6, CLOUD-49

## Context

People want to know what happened in their files: who added, changed, renamed, moved, trashed, restored, deleted, shared or commented, as in Nextcloud's Activity app. Each item's details sidebar should also show its history. The admin audit log (ADR-0018) records administrative actions for admins only. This feed is for everyone, and must show each person only what they may see.

## Decision

- **Triggers record events** in `activity.events` (migration 0030), on file and folder rows, new versions, grants, public links and comments. Every write path is therefore covered the same way: web, WebDAV, office saves, public links and the worker.
- **Who did it** comes from the transaction's principal: a person, a public link, or the system. File-drop uploads run as the system on a link's behalf and are marked with `app.via_link`, so they read "Someone with a public link uploaded …".
- **Noise control.**
  - Trashing or restoring a folder is one event, not one per item inside.
  - Path upkeep after a move records nothing.
  - Repeated saves by one person within 15 minutes are one "changed" event with a count, which covers office autosave and sync clients.
  - Deleting a whole space records nothing.
- **Visibility.** Row-level security shows an event when it is in one of your spaces, or under something currently shared with you. Each event stores its `path`: the folders above the item at the time, and the item itself. Losing access hides the history too. Events keep the item's name at the time, so they stay readable after renames and deletion. The feed says whether the item can still be opened.
- **API.** `GET /activity` (filters: everyone, by you, by others; all, file changes, sharing, comments; cursor paging). `GET /activity/files/{id}` gives one file, or a folder and everything inside it.
- **Live.** Each new event announces `activity:<space>` (ADR-0026).
- **Retention.** 180 days, pruned by the worker's maintenance schedule.
- **Web.** An "Activity" page in the sidebar, grouped by day, with links to items and folders. The details sidebar has "Comments" and "Activity" tabs.

## Consequences

- Photos and albums aren't in the feed yet. They have their own views, and adding them means new triggers on the media tables.
- People who only receive shares don't get live updates of the Activity page; they see changes on the next load. Live updates follow space topics.
- Events record what happened, not what the item is now. "Changed itinerary.txt" keeps the old name after a rename, as in Nextcloud.
