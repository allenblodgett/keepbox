# ADR-0004: Modular-monolith API with separately scalable workers and realtime

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-10

## Context

The project calls for "Node.js APIs and background workers … separately
scalable media/collaboration services". It must also stay easy to self-host on
a single small server. A microservice mesh (API gateway, service discovery,
per-service databases) would make every self-hoster run distributed-systems
infrastructure.

## Decision

We will split **by runtime profile, not by business domain**:

| Process              | Scales with        | Responsibilities                                                                                                                                        |
| -------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **web** (Next.js)    | page traffic       | UI rendering, static assets. No direct DB access.                                                                                                       |
| **api** (Fastify)    | request rate       | All synchronous HTTP: REST `/api/v1`, auth, share links, WebDAV, upload/download streaming, discovery. Stateless.                                       |
| **worker**           | job backlog        | Thumbnails/transcodes, metadata extraction, imports, outbox relay, webhooks, cleanup, scheduled tasks. Can be split by queue (`worker --queues media`). |
| **collab** _(later)_ | concurrent editors | WebSocket CRDT sync, presence, document snapshots (ADR-0010).                                                                                           |

There is **no separate API gateway**. The reverse proxy (Caddy by default)
routes `/api`, `/dav`, `/.well-known` → api, `/collab` → collab and everything
else → web. The API acts as the BFF for the web app.

Inside `apps/api`, code is organised as **domain modules** with explicit
public interfaces:

```
identity     users, sessions, local/OIDC/SAML/LDAP login        (CLOUD-2)
authz        groups, team spaces, roles, ACL evaluation          (CLOUD-17)
files        folders, files, versions, trash, uploads            (CLOUD-3)
sharing      invitations, public links, passwords, expiry        (CLOUD-21)
media        assets, albums, collections, metadata               (CLOUD-4)
documents    document records, snapshots, permissions            (CLOUD-5)
integrations webhooks, API tokens, MCP, WebDAV                   (CLOUD-7)
admin        instance settings, storage pools, audit log         (CLOUD-8)
```

Rules:

1. A module only reads and writes **its own tables** (ADR-0005). It reaches
   other modules through their exported service functions, never their tables.
2. Every module call that touches a user resource goes through `authz`
   (ADR-0008).
3. Cross-module side effects (e.g. "file uploaded → create media asset") go
   through **domain events** (ADR-0006), not direct calls.
4. Workers import the same module code and act as a system principal, with an
   explicit audit identity.

## Consequences

- One deployable API keeps self-hosting simple (one container, one config).
- Modules can be extracted into services later because their boundaries,
  tables and events are already explicit.
- Heavy CPU work (FFmpeg, RAW decode) never runs in the API process.
- Boundary rules need lint enforcement (follow-up: `eslint-plugin-boundaries`
  or dependency-cruiser once modules exist).

## Alternatives considered

- **Microservices + API gateway** carries high ops cost for self-hosters and
  premature boundaries.
- **Next.js route handlers as the API** couple the API to the UI framework and
  are awkward for WebDAV, streaming uploads and non-web clients.
