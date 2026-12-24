# ADR-0026: Realtime channel: Server-Sent Events fed by Postgres LISTEN/NOTIFY

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-6, CLOUD-46
- **Supersedes:** point 7 of ADR-0006 (Valkey pub/sub for realtime fan-out), and the `collab` process of ADR-0010

## Context

Open pages should show changes made elsewhere without a reload: another person adds a file to a shared folder, a phone uploads photos, the worker finishes thumbnails, someone stops sharing a folder you have open. Comments, notifications and presence (CLOUD-47 to CLOUD-50) build on the same channel. Requirements:

- Every write path is covered: web, WebDAV, office saves (WOPI), the worker, maintenance jobs.
- A change that rolls back is never announced.
- Authorization on every channel: nobody learns about something they can't see, and losing access takes effect at once.
- Resilient reconnects: nothing stays stale after a dropped connection, a restarted server or a sleeping laptop.
- Works across several API instances, behind the reverse proxy and the Next.js dev proxy.
- No new dependency to download or operate.

Document co-editing (cursors, merging) already happens inside the office server (ADR-0025), so this channel never carries document content.

## Decision

1. **Hints, not data.** A message says _which view_ changed (a topic such as `files:<space>:<folder>`), never what changed. Clients refetch through the normal API, so row-level security and the authz engine decide what they see. The channel can't leak content, and needs no per-message permission logic.
2. **Database triggers produce the hints.** Triggers on `files.nodes`, the `media` tables, the authz tables and `identity.sessions` call `pg_notify('cloud_realtime', topic)` (migration 0027). Postgres delivers notifications only when the transaction commits and drops duplicates within one transaction, so every write path is covered once and rollbacks are silent. Triggers skip invisible changes (path upkeep after a move) and announce a trashed or restored folder once, not once per item inside it.
3. **Every API instance LISTENs** on a dedicated connection and fans hints out to its own connections (`RealtimeHub`). No coordination between instances is needed. When the LISTEN connection comes back after a drop, every client is told to `resync`.
4. **Server-Sent Events** (`GET /api/v1/realtime`). One stream per tab. Topics are chosen with an ordinary request (`PUT /api/v1/realtime/{connectionId}/topics`), and only the session that opened a stream can steer it. SSE was chosen over WebSockets because:
   - the browser reconnects by itself;
   - it is plain HTTP through every proxy, and multiplexed over HTTP/2 in production;
   - the only client-to-server traffic (choosing topics, later presence) is rare and fits ordinary requests;
   - it needs no new library.
5. **Authorization.**
   - Topics are authorized when followed: the caller needs a role on the space, folder, file or album (`authz.effective_role`).
   - Any change to grants or memberships re-checks every open subscription. A topic that is no longer allowed is dropped and the client is sent `revoked`.
   - Streams close as soon as their session is revoked or the account is disabled, and are checked against session expiry every minute.
   - Open streams don't extend a session's idle timer.
   - Limits: 64 topics per stream, 16 streams per account.
6. **Client behaviour** (`useLive(topics, onChange)` in the web app).
   - Bursts are coalesced on the server (300 ms) and throttled on the client.
   - After a topic is confirmed, its view refetches once (subscribe, then fetch), so a change landing in that gap isn't missed. Reconnects therefore refresh everything.
   - Background tabs close their stream after 5 minutes and resync when shown again.
   - A quiet "Reconnecting…" hint appears only after 8 seconds offline.

Event types: `hello`, `change`, `revoked`, `resync`, `bye`.

## Consequences

- The API holds long-lived connections. This is cheap in Node (one socket and a timer per tab), and state stays in Postgres, so any instance can serve any tab.
- Postgres's notification queue (8 GB by default) absorbs bursts. Hints are tiny, and duplicates within a transaction are free.
- No `collab` process and no Valkey dependency for realtime. Valkey stays the job queue (ADR-0006).
- Native clients (CLOUD-40) use the same stream with a Bearer token.
- Each view has to declare its topics. A view that doesn't simply isn't live (e.g. Recent documents, which spans every space).

## Alternatives considered

- **WebSockets (`ws`, Socket.IO).** These need a new dependency and their own reconnect logic, and need care behind proxies. They are worth it only for high-frequency two-way traffic, which document co-editing would have been; the office server now handles that.
- **Valkey pub/sub published by the application after commit.** Every write path (WebDAV, WOPI, the worker) must remember to publish, and a crash between commit and publish loses the hint. Triggers make it impossible to forget.
- **Polling.** Simple, but either slow or wasteful. It was used by one page (People scan progress) and remains acceptable there.
- **Sending changed data in the event.** Faster for clients, but every message would need its own permission filtering, and the API already does that.
