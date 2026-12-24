# ADR-0013: Row-level security as defense in depth for per-user boundaries

- **Status:** Accepted. The authorization tables and performance are amended by ADR-0015.
- **Date:** 2026-11-19
- **Planner:** CLOUD-12 (resolves the open question in ADR-0008)

## Context

ADR-0008 makes the `authz` module the primary enforcement point. One forgotten
`WHERE` clause in application code would still leak one user's files to
another. The project goal requires permissions to hold "at the API,
storage-access and realtime collaboration layers, never just in the UI", so a
second, independent layer is worth its cost.

## Decision

**Access model in the schema (`packages/db/src/schema`):**

- Every content row (`files.nodes`, `media.assets`, `media.albums`,
  `documents.documents`) belongs to exactly one **space** (`authz.spaces`).
  Each user has one personal space, whose only member is that user, so content
  is private by default. Team spaces have user and group members with a role.
- **Grants** (`authz.grants`) give a user, group or (later) share link a role
  on a single resource. A grant on a folder covers its descendants through
  `files.nodes.path`, an ancestor-ID array maintained by a trigger. Grants can
  expire.
- Roles rank `viewer < commenter < editor < owner`.
- There are no tenant IDs anywhere (ADR-0002).

**Enforcement in PostgreSQL:**

- Content tables have `ENABLE` + `FORCE ROW LEVEL SECURITY`, so policies also
  bind the table owner, which is the application role.
- Each request runs in `withPrincipal(db, userId, fn)`. That sets
  transaction-local `app.principal_id` and `app.principal_ids` (the user plus
  their groups). Policies allow a row when the principal has a sufficient
  space role or grant.
- Background and admin work must opt in explicitly with `withSystem(db, fn)`
  (`app.system = on`).
- **Fail closed:** with no context set, content tables return nothing and
  reject writes.
- File versions are immutable (no UPDATE policy). Album contents can only
  reference assets the caller can already see.
- **Unsafe roles are refused:** superusers and `BYPASSRLS` roles ignore RLS, so
  api and worker refuse to start, and `/readyz` fails, if `DATABASE_URL` uses
  one. The Docker setup creates a non-superuser `cloud` role for this reason.
- The `authz` and `identity` tables are not under RLS yet. They are guarded by
  the application layer until CLOUD-17 defines who may manage memberships and
  grants.

**Verification:**

`packages/db/src/access-boundaries.test.ts` runs against a throwaway database.
It covers cross-user reads, listings, writes, inserts into foreign spaces,
foreign parents, versions, team-space roles via groups, grant inheritance,
expiry, revocation, albums, documents and the fail-closed default. Weakening a
single policy makes the suite fail.

## Consequences

- An application-layer authorization bug can no longer expose content
  directly. It would also need a policy bug.
- Every content query must run inside `withPrincipal` or `withSystem`. Code that
  forgets returns empty results rather than leaking, which is noisy in
  development but safe.
- **Limitation:** the session settings are trusted. SQL injection could set
  `app.system`. Possible future hardening is a separate `BYPASSRLS` role used
  only by workers, with the API role unable to elevate.
- **Performance:** policies add per-row checks. They use indexed lookups on
  `space_members(principal_id)`, `grants(principal_id)` and a GIN index on
  `nodes.path`. CLOUD-17 benchmarks listing queries at realistic sizes.
- PostgreSQL **18** is now the minimum, for native `uuidv7()`.
