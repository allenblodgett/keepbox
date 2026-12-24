# ADR-0012: Project license

- **Status:** Accepted (maintainer sign-off 2026-11-19)
- **Date:** 2026-11-19
- **Planner:** CLOUD-9

## Context

All capabilities must stay open source with no commercial feature gates.
Sustainability comes from support contracts, not licensing. A network service
can be modified and offered to users without ever "distributing" it, so
permissive licenses let a hosting provider take the code proprietary.

## Decision

We will license the project under **AGPL-3.0-or-later**. If shared client SDKs or
`packages/contracts` are published separately, they may be relicensed under a permissive license (Apache-2.0 or MIT) so
third-party integrations aren't constrained.

Rationale: network copyleft makes improvements made by hosted deployments
flow back. It is OSI-approved and is the norm in this space (Nextcloud,
Immich, Seafile CE). It does not restrict self-hosting or paid support.

## Follow-ups

- Dependency license audit (add `license-checker` or similar to CI). Every
  dependency must be compatible with AGPL-3.0. Note the Redis → Valkey choice
  in ADR-0006 for this reason.
- Contributor terms: **DCO** (`git commit -s`), no CLA. See `CONTRIBUTING.md`.
- Artcraft collaboration implications (CLOUD-9).
