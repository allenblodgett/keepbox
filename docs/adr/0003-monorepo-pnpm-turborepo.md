# ADR-0003: TypeScript monorepo with pnpm workspaces and Turborepo

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-11

## Context

The web UI, API, workers and (later) collaboration service share contracts,
database schema, authorization logic and storage adapters. Keeping them in sync
across repositories would slow a small team and make atomic changes impossible.

## Decision

We will use a single repository:

| Path                 | Purpose                                                                 |
| -------------------- | ----------------------------------------------------------------------- |
| `apps/web`           | Next.js (App Router) UI. Presentation only; talks to the API over HTTP. |
| `apps/api`           | Fastify HTTP API — the modular monolith (ADR-0004).                     |
| `apps/worker`        | Background job consumers and the outbox relay (ADR-0006).               |
| `apps/collab`        | _(reserved)_ Realtime document service (ADR-0010).                      |
| `packages/contracts` | Zod schemas and types shared by API and clients; the source of OpenAPI. |
| `packages/db`        | Drizzle schema, migrations and database client (ADR-0005).              |
| `packages/config`    | Typed, validated environment configuration.                             |
| `packages/logger`    | Structured logging (pino) with request/job correlation.                 |
| `packages/tsconfig`  | Shared TypeScript compiler settings.                                    |

Packages that come in later tasks are `packages/storage` (CLOUD-18),
`packages/authz` (CLOUD-17) and `packages/queue` (CLOUD-13).

Tooling:

- **pnpm** workspaces (strict, content-addressed, fast installs), pinned with
  `packageManager` and run through Corepack.
- **Turborepo** for task orchestration and caching (`build`, `lint`,
  `typecheck`, `test`).
- **TypeScript 6.0** (`strict`). TypeScript 7 (native) is deferred until
  typescript-eslint supports it.
- **ESLint** (flat config, typescript-eslint) + **Prettier**.
- **Vitest** for unit/integration tests.
- Internal packages are consumed as TypeScript source (`exports` → `src`), so
  there is no per-package build step during development. Apps bundle or
  compile for production.
- **Node.js 24 LTS**, pinned in `.nvmrc` and `engines`.

## Consequences

- One PR can change a contract and all its consumers atomically.
- Dependency boundaries must be policed (apps may depend on packages; packages
  never depend on apps; `packages/db` is not imported by `apps/web`).
- Contributors need Corepack enabled (`corepack enable`).

## Alternatives considered

- **Nx** is more powerful but heavier and more opinionated than we need now.
- **npm workspaces** have a weaker isolation story (phantom dependencies).
- **Polyrepo** makes coordinated contract changes painful.
