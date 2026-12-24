# ADR-0009: Versioned REST API described by OpenAPI generated from Zod contracts

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-1, CLOUD-7

## Context

The API is consumed by our web app, desktop/mobile clients that may lag
behind server upgrades, third-party integrations, and MCP tooling. Self-hosters
upgrade on their own schedule, so clients will meet servers of many versions.

## Decision

- Path-based major versions: `/api/v1/...`. Within a major version, changes
  are **additive only** (new endpoints, new optional fields, new enum values
  that clients must tolerate).
- Request and response schemas are **Zod** schemas in `packages/contracts`.
  Fastify validates them via `fastify-type-provider-zod`, and the OpenAPI 3.1
  document is generated from them and served at `/api/v1/openapi.json`. CI
  diffs the spec to catch breaking changes.
- Errors use RFC 9457 `application/problem+json`.
- Deprecations are announced with `Deprecation` and `Sunset` headers and kept
  for at least one minor release cycle.
- The discovery document (`/.well-known/cloud-configuration`, ADR-0002)
  advertises supported API versions and server capabilities so clients can
  feature-detect.
- Pagination is cursor-based. IDs are opaque strings (UUIDv7).

## Consequences

- One schema definition drives validation, types, docs and generated clients.
- A breaking change requires `/api/v2` running alongside v1 for a deprecation
  window.
