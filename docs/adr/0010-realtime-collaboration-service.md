# ADR-0010: Separate realtime collaboration service (engine choice deferred)

- **Status:** Superseded by ADR-0025 (documents are edited in a WOPI office server) and ADR-0026 (other realtime features run in the API over Server-Sent Events; no `collab` process).
- **Date:** 2026-11-19
- **Planner:** CLOUD-5, CLOUD-6, CLOUD-27

## Context

Concurrent document, spreadsheet and presentation editing needs long-lived
WebSocket connections, in-memory document state and CRDT/OT merge logic. These
have a different scaling and failure profile from request/response HTTP.

## Decision

- Realtime editing runs in a **separate `collab` process** (reserved at
  `apps/collab`). Its HTTP/WebSocket path is `/collab`.
- It authenticates connections with short-lived, document-scoped tokens minted
  by the API after an authz check (ADR-0008).
- Document state is persisted as **snapshots + incremental updates** in
  Postgres (`documents` schema) and/or blob storage, and debounced. The
  `documents` module owns those tables. Version history is built from
  snapshots.
- Multi-instance collab nodes coordinate through Valkey pub/sub. Sticky
  routing by document ID is preferred.
- Leading candidate: **Yjs** (MIT) with a Hocuspocus-style server. The final
  choice for rich text, spreadsheets and presentations and their import/export
  fidelity (DOCX/XLSX/PPTX/ODF) is made in CLOUD-27 against license
  compatibility (ADR-0012).

## Consequences

- The API stays stateless. Collab can scale and restart independently.
- One more process for self-hosters. The compose file includes it once
  documents ship.
