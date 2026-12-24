# Keepbox

A fully open-source, self-hosted private-cloud workspace: secure file storage,
a first-class photo/video library, collaborative documents, and open
integrations. Each installation is an independent, multi-user cloud.

- Architecture overview: [`docs/architecture`](docs/architecture/README.md)
- Decision records: [`docs/adr`](docs/adr/README.md)

## Repository layout

```
apps/
  web/         Next.js UI
  api/         Fastify API (modular monolith)
  worker/      Background jobs and outbox relay
packages/
  contracts/   Zod API contracts → OpenAPI
  db/          Drizzle schema, migrations, client, row-level security
  queue/       Domain events, outbox relay, BullMQ workers
  authz/       Permission matrix, sharing, spaces, groups, resource tokens
  storage/     Blob storage: local filesystem and S3-compatible backends
  files/       Folders, files, versions, trash, retention, resumable uploads, quotas
  config/      Validated environment config
  logger/      Structured logging
  tsconfig/    Shared compiler settings
```

## Getting started

Requirements: Node.js 24 (`.nvmrc`), Corepack, and PostgreSQL 18, Valkey and an
S3-compatible object store (Garage) from Homebrew or Docker.

```sh
corepack enable            # provides the pinned pnpm version
                           # (no sudo: corepack enable --install-directory ~/.local/bin pnpm)
pnpm install
cp .env.example .env
```

Start the backing services, using **one** of these:

```sh
# Homebrew (macOS)
brew install postgresql@18 valkey
brew services start postgresql@18 && brew services start valkey
/opt/homebrew/opt/postgresql@18/bin/psql -d postgres \
  -f docker/postgres-init.sql
brew install garage && ./scripts/setup-garage.sh   # S3-compatible storage + test bucket
brew install ffmpeg   # video posters/transcodes and test fixtures (photo metadata uses the bundled ExifTool)
brew install mailpit && brew services start mailpit   # local mail catcher: SMTP :1025, inbox http://localhost:8025

# Docker
pnpm services:up
```

Then:

```sh
pnpm db:migrate
pnpm dev                   # web :3000, api :4000, worker health :4001
```

Open http://localhost:3000. The page shows the instance ID served by the API's
discovery document.

Alternatively, open the repo in the Dev Container (`.devcontainer/`). It
installs dependencies, starts the services and applies migrations.

## Installing

See [deploy/README.md](deploy/README.md). In short:

- **A Linux server, VM or container** (Debian, Ubuntu, Fedora, RHEL-likes):
  `deploy/linux/keepbox-install.sh` installs Keepbox with everything it needs
  (PostgreSQL, Valkey, the office server, Caddy). Make a release with `deploy/release.sh` first.
- **Proxmox VE**: `deploy/proxmox/keepbox-ct.sh` makes an LXC container and runs that installer in it,
  or builds a container template.
- **Anything with Docker**: `deploy/docker` (Docker Compose).

## Everyday commands

| Command                         | What it does                                                             |
| ------------------------------- | ------------------------------------------------------------------------ |
| `pnpm check`                    | lint + typecheck + test + format check (what CI runs)                    |
| `pnpm test`                     | Vitest across all packages (needs Postgres, Valkey and Garage running)   |
| `pnpm --filter @keepbox/web e2e` | Browser tests (Firefox + Chromium) against the running dev stack         |
| `pnpm db:generate`              | Generate a SQL migration from schema changes in `packages/db/src/schema` |
| `pnpm db:migrate`               | Apply migrations to `DATABASE_URL`                                       |

The API and worker run TypeScript directly with Node's built-in type
stripping, so they have no build step. Use only erasable TypeScript syntax: no
`enum`, `namespace` or constructor parameter properties. The compiler enforces
this.

## Storage

File contents live in a blob store, either a local directory
(`STORAGE_DRIVER=local`, the default) or any S3-compatible service
(`STORAGE_DRIVER=s3`: AWS S3, Garage, MinIO, Cloudflare R2, Backblaze B2…).
Both backends pass the same contract tests (`packages/storage`). Metadata
always lives in Postgres ([ADR-0007](docs/adr/0007-storage-adapters.md)).

Admins can add more S3-compatible buckets as **storage pools** under
_Admin → Storage_ in the web UI, test them, make one the default, and choose
which pool each person's or team's new files go to. Keys are encrypted with
a key derived from `APP_SECRET`, so keep that secret safe and stable
([ADR-0019](docs/adr/0019-storage-pools.md)).

## Administration

Administrators manage people, groups, team spaces, storage and outgoing email
from _Administration_ in the web UI, and can review every sharing and admin
change under _Activity_ ([ADR-0020](docs/adr/0020-workspace-people-administration.md)).
In development, point _Admin → Email_ at Mailpit (SMTP `127.0.0.1:1025`,
security _None_) and read the messages at http://localhost:8025.

## Office documents

Word, Excel, PowerPoint and OpenDocument files open and are edited together in
a WOPI office server ([ADR-0025](docs/adr/0025-office-documents-via-wopi.md)).
**Collabora CODE is bundled**: `pnpm services:up` starts it with Postgres and
Valkey, and Keepbox connects it at start-up from `OFFICE_URL` / `OFFICE_WOPI_URL`
(see `.env.example`). Administrators can point _Admin → Office_ at another
server (Collabora Online, ONLYOFFICE Docs or Euro-Office) instead. Without an
office server these files still preview and download.

`OFFICE_WOPI_URL` is Keepbox's API as the office container reaches it:
`http://host.docker.internal:4000` with Docker Desktop, or
`http://host.lima.internal:4000` with [Colima](https://github.com/abiosoft/colima)
(`brew install colima docker && colima start --cpu 4 --memory 4 --vm-type vz`).
The browser test `e2e/office.spec.ts` uses this setup and skips itself
without it.

Collabora CODE is free and open source (MPL-2.0) and suits homes and small
teams; for larger organisations Collabora recommends its supported Collabora
Online, or use ONLYOFFICE Docs / Euro-Office.

## Single sign-on

People can sign in with an organisation account through OpenID Connect
(Keycloak, Microsoft Entra ID, Google Workspace, Okta, Authentik…). An
administrator adds providers under **Administration → Sign-in**:

1. Register Keepbox with the provider as a confidential web client. The
   redirect URI is shown on the page:
   `https://<your Keepbox>/api/v1/auth/sso/<short name>/callback`.
2. Paste the issuer URL, client ID and secret. Keepbox checks discovery on save.
3. Choose who may sign in (accounts created at first sign-in, allowed email
   domains), and optionally group and administrator mapping from a groups
   claim.

People with an existing password account connect it themselves under
**Security settings → Connected accounts**. Administrators can see and remove
connections from **People**.

For development, a Keycloak with a test realm is included (test data only;
see `dev/keycloak/README.md`):

```sh
docker compose -f docker-compose.dev.yml --profile sso up -d keycloak
```

### LDAP and Active Directory

Under **Administration → Sign-in → Directories**, add an LDAP or Active
Directory server (presets fill in the usual attributes). People then sign in
with their directory username or email and password; Keepbox never stores
those passwords. A scheduled sync keeps names, groups (including nested
groups) and administrator rights current, and disables accounts of people
who leave. **SAML** providers connect through a broker such as Keycloak
(ADR-0032).

A development OpenLDAP with test people and nested groups is included
(test data only; see `dev/openldap/README.md`):

```sh
docker compose -f docker-compose.dev.yml --profile ldap up -d openldap
```

## Database role

The app must connect as a regular role, **not a superuser or `BYPASSRLS`
role**. Those skip the row-level security that keeps each user's content
private ([ADR-0013](docs/adr/0013-row-level-security.md)), so the API and worker
refuse to start with one. `docker/postgres-init.sql` creates the right role.
CREATEDB is only needed so tests can create throwaway databases.

## License

[AGPL-3.0-or-later](LICENSE) ([ADR-0012](docs/adr/0012-open-source-license.md)). Contributions
are accepted under the [DCO](CONTRIBUTING.md).
