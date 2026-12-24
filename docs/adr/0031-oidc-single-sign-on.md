# ADR-0031: Single sign-on with OpenID Connect

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-2, CLOUD-15

## Context

Organisations want people to sign in with the accounts they already have, without a separate Keepbox password. The direction for Keepbox (2026-11-19) is:

- accounts created at first sign-in, with groups and administrator rights taken from the provider;
- existing local accounts can be connected, under the administrators' control.

SAML and LDAP are evaluated separately (CLOUD-16).

## Decision

- **OpenID Connect, authorization code flow with PKCE (S256), state and nonce.** It uses `openid-client` 6, an OpenID-certified library (MIT, by panva, the author of its two dependencies, `jose` and `oauth4webapi`). It validates the ID token's signature, issuer, audience, expiry and nonce. Versions are pinned to releases at least two weeks old (`pnpm-workspace.yaml` overrides).
- **Providers are configured by administrators** (`identity.sso_providers`, migration 0032), not in environment variables, so they can be changed without a restart.
  - Client secrets are sealed with the installation secret, like storage and email credentials.
  - Discovery is checked on save and on demand.
  - Plain-http issuers are accepted only when Keepbox itself runs on http (development).
- **Sign-in state** (PKCE verifier, nonce, return path) lives in `identity.sso_states`. It is stored by the hash of `state`, single use, expires after 10 minutes, and works across API instances. Return paths are restricted to this site.
- **Identities** (`identity.user_identities`) are keyed by provider and `sub`, never by email.
  - A first sign-in requires an email the provider marks **verified**, optionally limited to allowed domains.
  - With "create accounts at first sign-in", a passwordless account is created with a personal space. Otherwise the person is turned away with an explanation.
  - If an account with that email already exists, the person is told to sign in with their password and **connect the provider themselves** (proof of both). Linking by email is available but off by default, because it would let whoever controls the provider take over local accounts.
- **Groups and administrators.** A groups claim (names or paths) can be matched to existing groups, or groups can be created.
  - Only memberships the provider granted are removed when it stops listing them (`identity.sso_group_memberships`).
  - Members of a configured admin group become administrators. Rights the provider granted are removed with the group; rights granted in Keepbox are never removed.
- **Sessions.** An SSO sign-in creates an ordinary Keepbox session. The provider is the authenticator, so Keepbox's own two-step verification isn't asked for again. The session records its provider and the ID token (sealed). Signing out returns the provider's end-session URL (with `id_token_hint` and a return to the sign-in page), so the provider session ends too.
- **Administration and audit.** Provider changes, linking, unlinking and accounts created by single sign-on are recorded in the audit log. People can't disconnect their only way to sign in; administrators can.

## Consequences

- Tested end to end against Keycloak 26 (`dev/keycloak`, compose profile `sso`): 10 API tests drive the real login form, and a Firefox/Chromium test covers the browser flow.
- Back-channel logout isn't implemented. Disabling someone at the provider stops their next sign-in, not existing sessions, so administrators disable the account in Keepbox too.
- Desktop and mobile clients (CLOUD-39/40) will use the same providers through the system browser with PKCE and a loopback or app redirect.
