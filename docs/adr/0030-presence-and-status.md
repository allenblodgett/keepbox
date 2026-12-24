# ADR-0030: Presence and personal status

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-6, CLOUD-50

## Context

Working together is easier when you can see who else is looking at the same folder or album, and whether someone is around, busy or away, as in Nextcloud's user status or the avatars in shared documents. Live cursors inside documents come from the office server (ADR-0025).

## Decision

- **Presence rides on the realtime channel (ADR-0026).**
  - Each open tab is a row in `presence.connections` (migration 0031), kept by the API process that holds the stream. The table is unlogged: it is live state, rebuilt as tabs reconnect.
  - Heartbeats refresh it every 25 seconds. Rows older than 90 seconds don't count, and the sweep removes rows of processes that died.
- **A tab says which view it shows** (`PUT /realtime/{connectionId}/presence`). The view must be a topic the tab already follows, so it's already authorized.
  - `GET /presence?topic=` lists everyone else there, and only to people who may follow that topic.
  - Changes reach those people as `presence:<topic>` hints, from triggers. Heartbeats alone announce nothing.
- **Idle.** No keyboard or pointer use for 5 minutes, or a background tab, shows you as away.
- **Personal status** (`presence.statuses`): automatic (default), away, do not disturb or invisible, plus an optional message of up to 100 characters. Status and message can clear themselves after a set time; expiry is applied when read.
  - Everyone signed in can see others' statuses, as in a team chat. Invisible people appear offline and aren't listed anywhere.
  - Do not disturb mutes notification pop-ups; notifications still collect in the bell (ADR-0028).
- **Where it shows:**
  - avatars in the Files header and on album pages;
  - a dot and your message in the account menu;
  - dots in @mention suggestions, the share dialog's person picker and list, and team-space member lists (`GET /status/people`).

## Consequences

- Presence costs one small row write per tab per heartbeat. That's fine for self-hosted scale; at much larger scale it could move to Valkey with expiring keys.
- Status is the same for everyone, so there's no "visible only to my team". Invisible covers the privacy case.
- Desktop and mobile clients (CLOUD-40) can report presence through the same endpoints.
