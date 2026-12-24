# ADR-0002: One installation is one cloud — no server-side tenancy

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-1, CLOUD-2, CLOUD-12

## Context

The project goal states that each deployment is an independent, single-instance,
multi-user installation. It is not hosted multi-tenant SaaS. Organisations that
need isolation run separate installations. Clients (web, desktop, mobile) must be
able to connect to _several_ independent installations at once.

## Decision

- The server data model has **no tenant/organisation ID**. Every row belongs to
  the one installation that owns the database.
- Isolation _inside_ an installation is between **principals** (users, groups,
  team spaces). It is enforced by the authorization layer (ADR-0008), not by
  tenant partitioning.
- Installation-wide settings (identity providers, storage pools, branding,
  public-sharing policy) live in a singleton `instance` configuration.
- Each installation has a stable **instance ID** (UUID generated at first boot)
  and publishes a discovery document at `/.well-known/cloud-configuration`
  (API base URL, API versions, auth methods, instance ID, display name).
  Clients key every token, cache and local database by
  `(instanceId, accountId)`, which is how multi-cloud clients stay isolated
  (CLOUD-39, CLOUD-40).
- Cross-instance federation is out of scope for the MVP.

## Consequences

- Schemas, queries and indexes are simpler, with no `tenant_id` predicate to forget.
- Horizontal "hosting many customers" requires many installations; the
  deployment tooling (ADR-0011) must make that cheap.
- Instance ID must survive backup/restore and migration so clients don't see a
  "new server" after a restore.

## Alternatives considered

- **Shared-schema multi-tenancy** adds tenant predicates to every query and a
  larger blast radius for authz bugs. It contradicts the project goal.
- **Schema-per-tenant** has the same operational complexity without benefit
  for self-hosters.
