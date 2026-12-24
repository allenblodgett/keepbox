# ADR-0035: Scoped access tokens, service accounts, and keeping /api/v1 compatible

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-7, CLOUD-52

## Context

Scripts, integrations and automation need to call the API without a person's browser session. They should get only the access they need, through credentials that can be revoked one by one. Integrators also need the API to stay stable (ADR-0009). Until now nothing checked that.

## Decision

### Access tokens

- A token is a session of kind `token`, with **scopes**, a name, and an expiry of up to 366 days. Like every session, its secret is stored only as a hash and is revocable on its own. Its "last used" is the session's last-seen time.
- Tokens look like `cloud_pat_…`, so secret scanners (GitHub, GitLab) can find leaked ones. A token is shown once.
- **Scopes:** `files:read|write`, `photos:read|write`, `sharing`, `comments:read|write`, `activity:read`, `notifications`, and `admin` (administrators' tokens only). A `:write` scope includes its `:read`.
- **One table** (`apps/api/src/scopes.ts`) gives the scope each route needs, by path, and is checked in the auth hook for every request made with a token.
  - It **fails closed**: a route that isn't in the table can't be used with a token.
  - A test lists every route in the OpenAPI document, so a route nobody mapped can't slip through unnoticed.
  - Account security (`/auth/*`: passwords, two-step, sessions, tokens, connected accounts) is people only. **Tokens can't make tokens.**
- Scopes narrow what a token can do. They never grant more than its owner can do: authorization (ADR-0015) is unchanged.
- **Creating a token** needs a browser session signed in within the last 15 minutes.
- **Revocation:** tokens survive "sign out other devices" and password changes (automation shouldn't break). A **password reset** (account recovery) revokes everything, tokens included.

### Service accounts

- Administrators create service accounts (Administration → Automation). They are accounts with no password and a reserved `@service.invalid` address; they can't sign in.
- Things are shared with them like with anyone, and only administrators give them tokens, which may have no expiry.
- Every token and service-account action is in the audit log.

### API compatibility

- Each operation in the published OpenAPI document carries `security` and `x-token-scope`.
- A test reduces the document to its **surface** (operations; their parameters and request fields, marking required ones; their response fields and allowed values) and compares it with the committed `apps/api/openapi/v1-surface.json`:
  - Removed operations, removed response fields or values, newly required inputs and dropped inputs **fail**, even when refreshing the snapshot. Breaking changes need `/api/v2` (ADR-0009).
  - Additions only need `pnpm --filter @keepbox/api api:snapshot`, so every API change shows up as a reviewable diff in the commit.

## Consequences

- WebDAV clients that need a password will use access tokens once WebDAV ships.
- OAuth for third-party apps (CLOUD-55) and the MCP server (CLOUD-54) reuse these scopes.
