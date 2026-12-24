# ADR-0006: Transactional outbox + BullMQ on Valkey for jobs and domain events

- **Status:** Accepted (validated by the CLOUD-13 prototype, 2026-11-19). Point 7 superseded by ADR-0026.
- **Date:** 2026-11-19
- **Planner:** CLOUD-10, CLOUD-13

## Context

Uploads trigger media processing, shares trigger notifications, and deletions
trigger cleanup. These side effects must not be lost if a process crashes
between "commit metadata" and "enqueue job". They must also not run twice in
a harmful way.

## Decision

1. **Transactional outbox.** A module writes domain events to
   `events.outbox` _in the same transaction_ as its state change. Events are
   versioned and typed in `packages/queue` (`eventCatalog`), e.g.
   `files.version.created@v1`.
2. **Relay.** A worker relay reads unpublished outbox rows
   (`FOR UPDATE SKIP LOCKED`), publishes them to BullMQ queues and marks them
   published. Delivery is **at-least-once**.
3. **Queues.** Use **BullMQ** on a Redis-protocol server. The default
   distribution ships **Valkey** (BSD-3), not Redis, to keep the stack
   OSI-licensed. Queues are split by workload (`media`, `ingest`,
   `notifications`, `webhooks`, `maintenance`) so workers can scale per queue.
4. **Idempotency.** Each handler claims `(event_id, handler)` in
   `events.processed` in the _same transaction_ as its effects. A redelivery
   finds the claim and is skipped, and a failed attempt rolls back both.
   Effects outside Postgres (blob writes) must be idempotent by key. The relay
   uses the event ID as the BullMQ job ID, so re-relaying after a crash
   doesn't enqueue twice.
5. **Retries & DLQ.** Exponential backoff with a max attempts count per queue.
   Exhausted jobs, and malformed payloads immediately, are written to
   `events.dead_letters` in Postgres so they survive a Valkey wipe.
   `replayDeadLetter()` re-enqueues one after a fix.
6. **Observability.** Every job log line carries queue, job ID, event ID,
   type and attempt. Each failed attempt logs `will retry` with
   `attempt`/`maxAttempts`, and the worker's `/queues` endpoint reports job
   counts per queue.
7. **Realtime fan-out** (presence, "file changed" notifications to open
   clients) uses Valkey pub/sub. It is ephemeral, best-effort and never the
   system of record.
8. **Webhooks** (CLOUD-7) are just another outbox consumer.

## Consequences

- No lost side effects; Valkey can be wiped and rebuilt from the outbox.
- Handlers must be written to tolerate duplicates.
- Valkey is a required dependency for workers. A future "small mode" could
  use a Postgres-backed queue (e.g. pg-boss) behind the same interface.

## Prototype findings (CLOUD-13)

Tests cover these behaviours (`packages/queue/src/delivery.test.ts`,
`apps/worker/src/handlers/media-ingest.test.ts`), and mutation checks confirm
the tests fail when idempotency or job-ID dedupe is removed:

- Rolled-back transactions never produce jobs.
- Three concurrent relays deliver 20 events exactly once.
- A crash between enqueue and commit doesn't duplicate jobs.
- A duplicate delivery applies its effect once.
- Two transient failures followed by success apply the effect once, and both
  retries appear in the logs.
- Exhausted and malformed jobs are dead-lettered, and replay works exactly
  once.
- Sample ingest job: a committed photo upload becomes a media asset in the
  uploader's private library. It was also verified live against the running
  worker.

Known limits, to revisit when they matter:

- The relay polls (500 ms when idle). `LISTEN/NOTIFY` can cut latency later.
- The dead-letter row is written by the worker that ran the final attempt. If
  that process dies at that exact moment, the job remains only in BullMQ's
  failed set, which a periodic sweep can reconcile.
- Published outbox rows accumulate. A maintenance job should prune them after
  a retention window (CLOUD-8).

## Alternatives considered

- **Direct enqueue after commit** loses jobs on crash.
- **Kafka/NATS JetStream** are overkill to self-host for this workload.
- **pg-boss only** is simpler, but its throughput and realtime pub/sub are weaker.
  It stays a candidate for a single-container "lite" profile.
