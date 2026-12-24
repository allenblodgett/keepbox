# ADR-0005: PostgreSQL as system of record, with schema-per-module ownership

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-10, CLOUD-12

## Context

Metadata (users, ACLs, file trees, media records, document records, audit
events) needs transactions, rich querying, full-text search and reliable
backups. Binary content lives in object/local storage (ADR-0007).

## Decision

- **PostgreSQL 18+** (for native `uuidv7()`) is the only system of record for metadata. Redis/Valkey,
  search indexes and caches are always rebuildable from Postgres plus storage.
- Each API module owns a **Postgres schema** (`identity`, `authz`, `files`,
  `sharing`, `media`, `documents`, `integrations`, `admin`) plus a shared
  `events` schema for the outbox (ADR-0006). Foreign keys may point _into_
  `identity.users` and `authz` principals, which are stable, widely referenced
  identities. Other cross-module references are by ID without joins in
  application code.
- Primary keys are **UUIDv7** (time-ordered, index-friendly, safe to expose).
- **Drizzle ORM** defines the schema in TypeScript (`packages/db`).
  `drizzle-kit` generates SQL migrations, which are committed and reviewed.
  Migrations are forward-only. The `migrate` command runs as a one-shot
  container or step before api/worker start.
- Driver: `postgres` (postgres.js).
- Binary objects are referenced by a content key and checksum. Postgres never
  stores blobs.

## Consequences

- Backups = `pg_dump` (or PITR) + storage snapshot, coordinated by the backup
  tooling (CLOUD-8).
- Module ownership is visible in the database itself, which makes reviews and
  future extraction easier.
- Row-level security enforces per-user boundaries in the database (ADR-0013).

## Alternatives considered

- **Prisma** has a heavier runtime and less control over SQL and multi-schema
  setups.
- **Kysely + hand-written SQL migrations** is a good option, but Drizzle gives
  schema-as-code plus migration generation with similar SQL transparency.
- **Single `public` schema** makes ownership implicit and easy to erode.
