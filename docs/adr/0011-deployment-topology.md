# ADR-0011: Container-first deployment, Docker Compose reference topology

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-8, CLOUD-11

## Context

Self-hosters need a documented, reproducible way to install, upgrade and back
up an installation. Larger installations need to scale individual tiers.

## Decision

- Each app builds into an OCI image. The images are published per release and
  tagged by semver.
- **Reference topology (Docker Compose):**
  `caddy` (TLS, routing) → `web`, `api`, `collab`; `worker` (≥1, by queue);
  `migrate` (one-shot); `postgres`; `valkey`; storage = local volume or
  external S3 endpoint.
- A **Helm chart** for Kubernetes follows the same topology later (CLOUD-8).
- Configuration is 12-factor via environment variables, validated at boot by
  `packages/config`. The process fails fast with a readable error.
- Health endpoints: `/healthz` (liveness) and `/readyz` (DB/queue
  reachability) on api and worker.
- Upgrades: pull images → `migrate` → rolling restart. Migrations must stay
  compatible with the previous app version for one release (expand/contract).
- Development uses `docker-compose.dev.yml` for Postgres + Valkey only, with
  apps running on the host via `pnpm dev`, plus a Dev Container definition for
  a fully containerised environment.

## Consequences

- A single-host install is `docker compose up -d`.
- Expand/contract migrations take discipline but enable zero-downtime upgrades.
