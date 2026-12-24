# ADR-0008: Deny-by-default authorization enforced server-side in one engine

- **Status:** Accepted (model detail in CLOUD-17)
- **Date:** 2026-11-19
- **Planner:** CLOUD-2, CLOUD-12, CLOUD-17

## Context

Users own private content by default. One user must never reach another's
content without explicit authorization. Permissions must hold at the API,
storage-access and realtime layers, never only in the UI.

## Decision

- A single `authz` module answers `can(principal, action, resource)` and
  produces **query filters** for listings (`accessibleResources(principal,
type)`), so list endpoints don't post-filter.
- **Deny by default.** Access comes only from ownership, a direct grant
  (user/group → resource → role) or inheritance from a parent container
  (folder, team space, album).
- Roles: `owner`, `editor`, `commenter`, `viewer`, plus link-scoped
  capabilities for public shares (`view`, `upload`, `edit`). The full matrix is
  defined in CLOUD-17.
- Enforcement points:
  1. **API**: every route declares its required action. A Fastify hook fails
     closed if a route has no declaration.
  2. **Storage**: blob access only via the API (or short-lived presigned URLs
     minted _after_ an authz check).
  3. **Realtime**: the collab service validates a short-lived, document-scoped
     token issued by the API and rechecks on permission-change events.
  4. **Workers** act as an explicit system principal and record the user who
     triggered the job.
- **Tests:** CLOUD-12 adds a cross-user access test suite. Each resource
  endpoint is exercised as an unrelated user and must return 404 (not 403)
  for private resources, so their existence isn't leaked.
- **Defense in depth:** PostgreSQL row-level security enforces the same
  boundaries in the database (ADR-0013).

## Consequences

- One place to audit and test; the UI only _hides_ actions it knows will fail.
- Listing performance depends on the inheritance model. CLOUD-17 must pick a
  closure table or materialised paths.
