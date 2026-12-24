# ADR-0037: Keepbox as an OAuth 2.1 authorization server

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-7, CLOUD-56

## Context

Third-party apps, and especially AI assistants connecting through MCP (CLOUD-54), need to act for a person without seeing their password or holding an all-powerful session. Access tokens (ADR-0035) suit scripts a person sets up themselves. Apps need the usual "Connect" flow: a consent screen, scoped and expiring tokens, and a way to disconnect. MCP's authorization spec builds on OAuth 2.1: PKCE, server metadata, dynamic client registration and resource indicators.

## Decision

- **Our own minimal authorization server**, not a library such as `oidc-provider`. It's a small surface (one grant type plus refresh). It reuses our sessions, scopes and audit log, and needs no new dependency. It isn't an OpenID provider; apps that want to know who signed in call `GET /api/v1/auth/session`.

### Flow

- **Authorization code + PKCE (S256 only).** There is no implicit grant, no password grant, and no "plain" PKCE.
  - Codes last 60 seconds and work once. A code used twice ends the grant it produced (RFC 6749 §4.1.2).
- **Consent screen** at `/oauth/authorize` (web):
  - Shows who's asking, the account being used, where the browser goes back to, and whether an administrator registered the app or it registered itself.
  - **People can untick scopes**; the app gets what was left, as `scope` in the token response.
  - Only browser sessions can approve.
- **Refused requests:** an unknown app or an unregistered redirect address gets an error page and is never redirected. Other errors go back to the app with `error` and `state`.
  - Every redirect carries `iss` (RFC 9207) to prevent mix-up attacks.
- **Tokens:**
  - Access tokens (`cloud_oat_…`) are sessions of kind `oauth`, last one hour, and carry the grant's scopes. The auth hook and scope table from ADR-0035 apply unchanged, so `/auth/*` and the admin scope stay out of reach.
  - Refresh tokens (`cloud_ort_…`) last 90 days and **rotate on every use**. Replaying a used one ends the grant. That revocation commits in its own transaction, so the error that follows can't roll it back.
  - A refresh can narrow scopes, never widen them.
- **Resource indicators (RFC 8707):** the API (the default) or `${PUBLIC_URL}/mcp`. Tokens bound to MCP are refused by `/api/v1`.

### Endpoints

- Metadata at `/.well-known/oauth-authorization-server` (RFC 8414).
- `POST /api/v1/oauth/token`, `/revoke` (RFC 7009) and `/register` (RFC 7591) are form or JSON endpoints that other sites' apps call.
  - They're CORS-open and skip the Origin (CSRF) check, since they don't use cookies.
  - They're rate-limited, and responses are `no-store`.

### Clients and connections

- **Clients:**
  - Administrators register trusted apps under Administration → Automation. Apps with a server get a secret (`cloud_cs_…`, stored hashed, shown once); others are public and rely on PKCE.
  - **Self-registration (RFC 7591) is on by default**, because MCP clients rely on it. Administrators can turn it off.
  - Allowed redirect addresses: https, loopback http (any port, RFC 8252), or an app's own reverse-domain scheme. No fragments.
  - Self-registered apps that have no live connection after a week are pruned.
- **Connections:** Account → Security → Connected apps lists each connection, with Disconnect.
  - Turning an app off or deleting it ends everyone's connections.
  - A **password reset** (account recovery) disconnects every app. A normal password change and "sign out other devices" don't, as with access tokens.

### Also fixed

- Sliding idle expiry is now per session kind: browsers use their configured hours, apps 30 days, and tokens have none.
  - Before this, using an app session or a personal access token shortened its idle window to the browser's.

## Consequences

- The MCP server (CLOUD-54) advertises this server in its protected-resource metadata and accepts only tokens bound to `/mcp`.
- Client ID Metadata Documents (client IDs that are URLs, newer MCP spec) can come later. That needs fetching remote JSON, behind the same SSRF guard as webhooks.
- App logos aren't loaded on the consent screen. A remote image would tell the app's server who is looking.
