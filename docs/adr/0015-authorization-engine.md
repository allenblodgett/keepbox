# ADR-0015: Authorization engine: roles, grants, inheritance and revocation

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-17. Builds on ADR-0008 and ADR-0013, and closes
  ADR-0013's open item on the `authz` tables.

## Context

ADR-0013 enforced per-user boundaries on content tables, but left four
things open:

- who may change memberships and grants
- the action-level permission model
- how previews and realtime sessions authorize
- performance at realistic sizes

## Decision

### One role scale, one answer

Spaces and grants share four cumulative roles: `viewer < commenter < editor
< owner`. A caller's **effective role** on a resource is the strongest of:

- their space membership, directly or through any group they're in
- a grant on the resource, or for files a grant on any ancestor folder
  (inheritance through `files.nodes.path`)
- viewer on a photo, if they can see a shared album containing it

Expired grants never count. `authz.effective_role(type, id)` in Postgres is
the single implementation. The engine (`packages/authz`) calls it, and the
row-level policies express the same rules, so the API check and the database
check can't drift apart. A test asserts that they agree.

### Permission matrix (`packages/authz/src/matrix.ts`)

| Action                                                                                                | Minimum role |
| ----------------------------------------------------------------------------------------------------- | ------------ |
| view, download, preview                                                                               | viewer       |
| comment                                                                                               | commenter    |
| edit (incl. joining a live editing session), upload, rename, move, trash, restore                     | editor       |
| share (grant others access), list access                                                              | editor       |
| manage access (change or revoke anyone's), grant owner, delete permanently, manage team-space members | owner        |

### Sharing rules

- **No escalation:** you can't grant more than your own role, and only owners
  grant `owner`.
- Only owners can _reduce_ someone's existing access.
- A grant can be revoked by an owner of the resource, by the person who
  created it (while they can still share), or by the grantee ("leave").
- **Team spaces:** any user can create one and becomes its owner. Only owners
  manage members, a space always keeps at least one owner, and members can
  leave. Personal spaces never get members; personal content is shared with
  grants.
- **Groups:** administrators create them. Administrators and group managers
  manage membership, and members can leave.

### Errors don't leak existence

No access at all gives **404**. Visible but insufficient role gives **403**.

### The authorization tables are protected too

Row-level security now covers `grants`, `space_members`, `spaces`,
`group_members` and `groups`:

- Users can read only the grants and memberships that apply to them, which is
  all the content policies need. Listing a resource's full access list goes
  through the engine (`list_access`).
- Groups are a readable directory.
- **All writes require system context.** The engine authorizes first and then
  writes with `elevated()` in the same transaction, so the check and the
  change commit atomically. No user-context SQL can grant itself access, and
  the tests prove direct inserts fail.

### Revocation is immediate

There is no cache of permissions. Every query re-evaluates against current
rows, so a revoke, membership removal or group departure applies to the very
next request. Each change publishes `authz.access.changed@v1` or
`authz.group.membership.changed@v1` to the outbox, so long-lived consumers
can drop access straight away. Those consumers are the realtime collaboration
service and preview caches.

### Previews and realtime sessions

`POST /api/v1/tokens` mints an HMAC-signed resource token:

- It is minted only after a full authorization check.
- It is bound to one resource, one action and the caller, carries the role,
  and expires within 5 minutes (60 maximum).
- Its key is derived from `APP_SECRET`.

Preview URLs carry it, and the collab service verifies it on connect and
re-checks on `authz.access.changed`. A revoked user therefore loses previews
when their token expires at the latest, and live editing immediately once
the collab service consumes the event.

### Performance

The file-tree policies compute the caller's space IDs and granted IDs once
per query, as InitPlans, not per row. `packages/db/bench/listing.ts` measured
these timings with 500 users, 120k files and 5,000 grants. Each one includes
the full `withPrincipal` transaction, on an M-series laptop.

| Query                                              | p50    | p95    |
| -------------------------------------------------- | ------ | ------ |
| list own folder                                    | 1.1 ms | 1.9 ms |
| list 1,000-item team folder (via group), first 200 | 1.9 ms | 2.1 ms |
| "shared with me"                                   | 0.9 ms | 1.0 ms |
| effective role of one file                         | 0.9 ms | 1.0 ms |
| someone else's folder (denied)                     | 0.8 ms | 0.9 ms |

Before this optimisation the team folder took 10.6 ms, and the evaluation
cost grew with folder size.

## Consequences

- New resource types must be added to `effective_role`, the matrix and the
  grant check constraint together.
- A user with a very large number of individual grants makes the per-query
  grant array larger. Revisit, for example with a grants-by-resource join,
  if anyone approaches tens of thousands.
- The user directory (`/directory/users`) lets signed-in users find others by
  name or email so they can share. That fits one installation being one
  security domain. An admin setting to restrict it can come later.
- Public share links (`link` principals) plug into the same grants and roles
  in CLOUD-21.
