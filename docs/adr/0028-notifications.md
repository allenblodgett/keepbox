# ADR-0028: Notifications in the app and by email

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-6, CLOUD-48

## Context

People need to hear about things that concern them: a mention, a new share, replies, uploads to their public links, a nearly full space, and (for admins) a broken office server. They should hear about each without noise or duplicates, and email, which leaves the installation, must say no more than needed.

## Decision

- **Created from domain events by the worker** (`notifications` queue, ADR-0006).
  - The events: `comments.comment.posted`, `authz.access.granted` (new), `sharing.link.uploaded` (new), `files.version.created` / `media.asset.created` (quota) and `admin.office.health` (new).
  - Handlers are idempotent through the processed ledger, and they re-check every recipient's current access (`authz.users_with_access`) when delivering.
  - The code lives in `@keepbox/notifications`, shared by the worker and the API. The mailer moved to `@keepbox/mail` for the same reason.
- **One row per notification** (`notifications.notifications`, migration 0029). Row-level security limits each person to their own; only the system creates them.
  - Unread notifications with the same `group_key` merge: "3 new comments on …", "5 files were uploaded …".
  - Wording and links are computed when read (`describe`, `linkFor`) from data captured at the time.
  - Read notifications are pruned after 90 days.
- **Preferences** (`notifications.preferences`). Only differences from the defaults are stored, so better defaults reach everyone later. Each type has an in-app and an email switch.
  - On by default, both in the app and by email: mentions, shares, quota and admin alerts.
  - In the app only by default: replies and link uploads.
  - Email frequency: as it happens (default), once a day, or never.
- **Email** runs once a minute from the maintenance scheduler (one run per tick, however many workers).
  - "As it happens" waits for 2 quiet minutes (at most 10) and sends one email per burst.
  - Anything already read in the app is never emailed. "Daily" sends one digest.
  - **Comment text is left out of emails unless the person opts in**, and no email is sent until Admin → Email is set up. Notifications waiting more than a day are then dropped from the email queue.
- **The bell.**
  - It shows the unread count (also in the tab title), the list, mark all read, dismiss and "Show older". New arrivals show a toast with "View".
  - It is live over `notifications:<user id>`, a realtime topic only its owner may follow (ADR-0026).
  - Opening a notification marks it read and goes to the item: `/files?open=<id>` finds the item's folder, or "Shared with me" when the folder isn't visible, and can open the comments. Photos and albums open their info or comments panels.
- **Quota warnings** fire at 90% and when full, at most weekly per level, to the space's owners. Each space is checked at most every 5 minutes per worker.
- **Office health** is re-checked every 10 minutes by the API. Only a change between working and failing tells admins, once, even with several API processes checking.

## Consequences

- Browser (OS) push notifications and mobile push wait for the clients (CLOUD-40). Presence and "do not disturb" arrive with CLOUD-50.
- Notifications are in English. Wording lives in one place (`describe`) for later translation.
- Admin alerts only cover the office server so far. Failed background jobs are a natural next one.
