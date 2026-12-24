# Keepbox architecture overview

Keepbox is a self-hosted private-cloud workspace. **One installation is one
cloud** ([ADR-0002](../adr/0002-single-instance-no-tenancy.md)): it has its own
users, groups, database, storage, identity providers and security boundary.
Clients can connect to many independent installations.

## System diagram

```mermaid
flowchart LR
  subgraph Clients
    B[Browser]
    D[Desktop / mobile clients<br/>multi-server accounts]
    X[Integrations<br/>REST · WebDAV · MCP · webhooks]
  end

  B & D & X --> P[Caddy reverse proxy<br/>TLS · routing]

  P -- "/*" --> WEB[web<br/>Next.js UI]
  P -- "/api /dav /.well-known" --> API
  P -- "/office (WOPI client)" --> OFF[Office server<br/>Collabora CODE · co-editing]
  OFF -- "WOPI /api/v1/wopi" --> API
  WEB -- "HTTP /api/v1" --> API

  subgraph API[api — Fastify modular monolith]
    direction TB
    ID[identity]:::m
    AZ[authz]:::m
    FI[files]:::m
    SH[sharing]:::m
    ME[media]:::m
    DO[documents]:::m
    IN[integrations]:::m
    AD[admin]:::m
  end

  API -- "SQL + outbox (same txn)" --> PG[(PostgreSQL<br/>system of record)]
  API -- "stream blobs" --> ST[(Blob storage<br/>local FS · S3-compatible)]
  PG -. "LISTEN/NOTIFY change hints → SSE /api/v1/realtime" .-> API
  VK[(Valkey<br/>job queues)]

  W[worker ×N<br/>media · ingest · webhooks · maintenance] --> PG
  W --> ST
  VK <--> W
  W -- "relay outbox → queues" --> VK

  classDef m fill:#0f766e,color:#fff,stroke:#0f766e
```

## Processes and boundaries

| Process    | Owns                                                  | Must not                                                  |
| ---------- | ----------------------------------------------------- | --------------------------------------------------------- |
| **web**    | UI, routing, client state                             | Touch the DB, storage or queues directly                  |
| **api**    | All synchronous business logic, authz, blob streaming | Run CPU-heavy work (transcode, RAW decode)                |
| **worker** | Async jobs, outbox relay, webhooks, GC, schedules     | Serve user HTTP traffic                                   |
| **office** | Document editing and co-editing (ADR-0025)            | Read files on its own (only through WOPI with API tokens) |

Domain modules inside the API each own one Postgres schema
([ADR-0005](../adr/0005-postgres-data-ownership.md)) and talk to each other
through exported services or domain events
([ADR-0004](../adr/0004-modular-monolith-api.md),
[ADR-0006](../adr/0006-jobs-and-events.md)).

## Data ownership

| Data                            | Store                          | Owner         | Rebuildable?            |
| ------------------------------- | ------------------------------ | ------------- | ----------------------- |
| Users, sessions, IdP links      | Postgres `identity`            | identity      | — (source of truth)     |
| Groups, team spaces, grants     | Postgres `authz`               | authz         | —                       |
| Folders, files, versions, trash | Postgres `files`               | files         | —                       |
| Share links, invitations        | Postgres `sharing`             | sharing       | —                       |
| Media assets, albums, metadata  | Postgres `media`               | media         | metadata re-extractable |
| Document records, snapshots     | Postgres `documents` (+ blobs) | documents     | —                       |
| Domain events (outbox)          | Postgres `events`              | platform      | —                       |
| File/version content, previews  | Blob storage                   | files / media | previews: yes           |
| Job queues                      | Valkey                         | platform      | yes (from outbox)       |

## Request lifecycle (example: upload a photo)

1. The client asks for an upload session from `POST /api/v1/uploads`. **authz**
   checks `files:write` on the target folder.
2. Chunks stream to the API, which writes to the blob store and verifies the
   SHA-256 on completion.
3. In one transaction, **files** inserts the file and version rows and writes
   `files.file.created@v1` to the outbox.
4. The worker relay publishes the event to the `media` queue. The media handler
   (idempotent on event ID) creates the media asset, extracts EXIF/XMP and
   generates thumbnails.
5. Each committed change fires a Postgres trigger (`pg_notify`). Every API
   instance hears it and tells open tabs following that library that it
   changed; they refetch, and the new photo and its thumbnail appear
   (ADR-0026).

## Scaling path

- **Small** (single host): one of each container, local disk storage.
- **Medium**: S3-compatible storage, 2+ api replicas, dedicated `media`
  workers on bigger CPUs/GPUs.
- **Large**: managed/replicated Postgres, Valkey with replicas, several
  office servers, Kubernetes via Helm. Realtime streams need no sticky
  routing: every api replica LISTENs to Postgres itself (ADR-0026).

## Decision records

See [`docs/adr`](../adr/README.md).
