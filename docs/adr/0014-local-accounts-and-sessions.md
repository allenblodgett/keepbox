# ADR-0014: Local accounts and server-side sessions

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-14

## Context

Every installation needs working sign-in before any SSO is configured
(CLOUD-15/16). Browsers and native multi-server clients (CLOUD-39) both need
credentials, and sessions must be revocable immediately, for example after a
password change, a lost device or a disabled account.

## Decision

**Passwords:**

- Argon2id via Node's built-in `crypto.argon2`, with OWASP baseline
  parameters (19 MiB, t=2, p=1). Hashes are stored in PHC format in
  `identity.password_credentials`, and hashes with outdated parameters are
  upgraded on the next sign-in.
- Policy is 10–256 characters, with no composition rules (NIST 800-63B).

**Sessions:**

- Opaque 256-bit random tokens, _not_ JWTs, so revocation is immediate and
  nothing sensitive sits in the token. Only the SHA-256 of a token is stored.
- Browsers get the token as an `HttpOnly; SameSite=Lax; Path=/` cookie
  (`__Host-` prefixed and `Secure` over HTTPS). Native clients send it as
  `Authorization: Bearer`.
- Idle timeout (default 14 days, sliding) plus an absolute lifetime (default
  30 days).
- **Rotation:** a new token is minted at sign-in, at MFA completion, on
  password change and on MFA changes, and the old one is revoked. Sessions
  are never upgraded in place, which rules out session fixation.
- Password change and password reset revoke every other session. Disabling
  an account invalidates its sessions on their next use.

**Abuse resistance:**

- Unknown email and wrong password give an identical 401 after identical
  work (a dummy hash is verified for unknown emails).
- Per-account lockout after 5 consecutive failures, with doubling delays
  from 15 minutes up to a 24-hour cap. Failed MFA codes count toward it too.
- Per-IP rate limits on credential endpoints. `TRUST_PROXY` controls which
  peers may set `X-Forwarded-For`.
- **CSRF:** unsafe methods are refused when `Origin` is another site.
  Cookie-authenticated writes must carry `Origin`. Bearer clients are
  unaffected.

**Password reset:**

- Single-use, 30-minute tokens, stored hashed. A new request voids older
  links, and the endpoint always answers 202.
- Delivery is behind a `Notifier` interface. Until email exists, development
  logs the link and production logs only that nothing was sent.

**MFA:**

- TOTP (RFC 6238) secrets are encrypted with AES-256-GCM, using a key derived
  from `APP_SECRET`.
- A password alone yields an `aal 0` session that can only call
  `/auth/mfa/verify` and expires in 10 minutes.
- Codes are accepted at ±1 time step, and each step is used at most once.
- Ten one-time recovery codes are HMAC-hashed.
- Enrollment requires a sign-in within the last 15 minutes.
- WebAuthn/passkeys can be added as another `mfa_factors.kind`.

**Fail-closed routes:** every route declares `config.auth` (`public`,
`mfa-pending`, `user` or `admin`), and the server refuses to start otherwise.

**First run:** `POST /api/v1/setup` creates the first administrator, only
while no users exist. It is serialized with an advisory lock.

## Consequences

- Each authenticated request makes one indexed lookup on `sessions` and
  throttles writes to `last_seen_at` to once a minute.
- `APP_SECRET` must be backed up with the database. Losing it invalidates
  TOTP secrets and recovery codes, so users would have to re-enroll.
- The in-memory per-IP rate limiter is per API process. With several replicas
  it should move to a Valkey store.
- Email delivery, audit logging of security events (CLOUD-8) and passkeys
  are follow-ups.
