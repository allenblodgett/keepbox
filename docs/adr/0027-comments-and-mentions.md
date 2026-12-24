# ADR-0027: Comments and @mentions

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-6, CLOUD-47

## Context

People discuss files, folders, photos and albums where they are, as in Nextcloud's sidebar comments or Google Photos' album activity. Mentions must reach the right people, but a comment must never reveal an item, or a person's involvement, to someone who couldn't otherwise see it.

## Decision

- **One `comments` schema** for all commentable types (`files.node`, `media.asset`, `media.album`), keyed by resource type and ID like grants. `comments.reads` records when each person last read a thread, which gives unread counts.
- **Authorization follows the item.**
  - Viewers read comments; commenters and above write them (the `comment` action of ADR-0015). Authors edit their own comments.
  - Authors delete their own comments, and the item's owner may delete anyone's.
  - Row-level security enforces all of this in the database (migration 0028), so nobody can write as someone else or read comments on an item they can't see, whatever the API does.
- **Mentions are stored as `@{user id}`** in plain text and shown with the person's current name.
  - On save, only people who can see the item stay mentioned. Anyone else is written as their plain name, and unknown IDs are dropped.
  - Suggestions come from the same list, `authz.users_with_access()`: space members, grants on the item or any folder above it, and shared albums containing a photo, with groups expanded.
  - The caller must be able to see the item to get suggestions.
- **Events.** A new comment, or an edit that adds mentions, publishes `comments.comment.posted@v1` with only the newly mentioned people. Notifications (CLOUD-48) deliver it.
- **Live.** Triggers announce `comments:<type>:<id>` and the containing folder's listing (for badges) over the realtime channel (ADR-0026).
- **Lifecycle.** Comments stay with items in the trash and are removed when the item is deleted for good (triggers on the resource tables).
- **Plain text only.** No Markdown or HTML. Links are made clickable when shown. Limit: 10,000 characters.

## Consequences

- No threading or reactions. Nextcloud has neither on files; they can be added later with a `parent_id` and a reactions table.
- Display names are visible to anyone who can see a comment, as they already are in the share dialog.
- Recent documents and other cross-space views show no badges (counts are requested per listing).
