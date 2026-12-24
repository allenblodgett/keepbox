# ADR-0036: Webhooks — signed, retried deliveries of what the owner can see

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-7, CLOUD-53

## Context

Automation tools (n8n, Home Assistant, Zapier, custom scripts) want to hear about changes as they happen instead of polling. A webhook sends data out of the server, so it must never leak something its owner couldn't see. It also mustn't become a way to probe the server's own network (SSRF).

## Decision

### Events

- **A public catalog, version 1** (`@keepbox/webhooks` `catalog.ts`, also served at `GET /api/v1/webhooks/events`):
  - `file.created|updated|renamed|moved|trashed|restored|deleted|shared|unshared|link_created`;
  - `comment.created`, `photo.added` and `ping`.
- Types are only ever added; payloads only gain fields.
- **Envelope:** `{ id, type, version: 1, timestamp, data: { item, actor, details } }`. The item includes a link back to the web app.
- **Where events come from:** the activity feed (ADR-0029). A trigger on `activity.events` writes `activity.recorded@v1` to the outbox in the same transaction (ADR-0006), including each further save counted into an existing entry. Photos come from `media.asset.created@v1`.
  - So webhooks see exactly what the activity feed records, with the same rules: system work and previews are excluded, and uploads through public links appear as "link".

### Visibility

- The worker turns each event into deliveries, one per matching webhook. Before queuing one, it re-reads the event **as the webhook's owner**, through row-level security, using the activity feed's own visibility rules. An event the owner can't see is never queued.
- Optional **folder filter**: only things inside that folder. Unique `(webhook, event)` keys stop duplicates.
- Webhooks belong to people, or to service accounts (ADR-0035). They can be managed in the web app or with an access token that has the `webhooks` scope.

### Delivery

- **Signatures follow Standard Webhooks** (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<HMAC-SHA256>`), so receivers can use its libraries.
  - `webhook-id` is the event's key, so receivers can drop retries they already handled.
  - The secret (`whsec_…`) is shown once, can be replaced, and is stored sealed.
- **Retries:** the maintenance loop sends due deliveries every 5 seconds. Each delivery is leased first (`FOR UPDATE SKIP LOCKED`), so several workers never send the same one.
  - Failures retry after 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours, 12 hours and 24 hours (about two days in all), then give up.
  - **15 failures in a row turn the webhook off**, with the reason shown. Turning it back on resets the count.
  - The delivery log (status, response code, error, timing) is kept 30 days, and any entry can be redelivered.
- **SSRF protection:**
  - Addresses must use https and can't contain credentials.
  - The host is resolved, every address is checked (loopback, RFC 1918, link-local and cloud metadata, carrier-grade NAT, ULA, multicast), and the connection goes to the checked address, so DNS rebinding can't swap in another.
  - Redirects aren't followed, and requests time out after 10 seconds.
  - **Only administrators** can let a webhook reach private networks, which also allows http. That's for a LAN n8n or Home Assistant.

## Consequences

- Delivery is at least once. Receivers deduplicate on `webhook-id`.
- New event types come from new activity actions or new outbox events, plus a catalog entry.
- The MCP server (CLOUD-54) and extensions (CLOUD-55) can subscribe through the same mechanism.
