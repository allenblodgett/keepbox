# ADR-0033: Apps on several servers: discovery, browser sign-in, isolation

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-2, CLOUD-39 (design; server side built). The apps themselves come later (CLOUD-40, CLOUD-45).

## Context

Keepbox has no central service: every installation is independent (ADR-0002). Desktop and mobile apps must let someone add any server by its address, sign in however that server allows, and use several servers and accounts side by side without any data or credential crossing between them.

## Decision

### Discovery

An app asks `https://<address>/.well-known/cloud-configuration` for:

- `instanceId` (generated once per installation), the name and the API base URL;
- the API versions;
- **`authMethods`** (`local`, plus `oidc` and `ldap` when set up) and the identity providers by name;
- **`clientLoginUrl`** and the realtime stream URL.

The app stores the `instanceId` with the account. If an address later reports a different `instanceId`, the app stops and asks: the server was reinstalled, or this isn't the same server.

### Signing in: always through the browser

Apps never ask for passwords. Following RFC 8252 (OAuth for native apps) and the device-authorization pattern, as in Nextcloud's Login Flow v2:

1. The app sends `POST clientLoginUrl` with a name (for example "Keepbox Desktop on Allen's MacBook"). It gets back a `loginUrl`, a short `code` (8 characters, no look-alikes), a secret `pollToken` and an expiry (10 minutes).
2. The app opens `loginUrl` in the system browser and shows the code.
3. The person signs in there by any method: password and two-step, single sign-on, or a directory. They then see the app's name, the code and where the request came from, and choose **Allow** or **Don't allow**. The code check stops someone sending a link to approve _their_ app.
4. The app polls `POST /api/v1/auth/client-login/poll` (202 waiting, 410 refused or expired). On approval it receives its **own app token**, handed over once, together with `instanceId`.

App tokens are ordinary sessions of kind `app`:

- They are named and listed under Security → Sessions, and can be signed out there.
- They end after 30 idle days or 180 days at most, and are as strong as the browser sign-in that approved them.
- Signing the app out (`POST /auth/logout` with its token) ends only that app.
- Like every token, they are random, stored only as a hash, and mean nothing to any other installation.

### Keeping servers and accounts apart (the apps' rules)

- **Account key** = `instanceId` + user ID. Everything an app stores lives under it.
- **Credentials:** one entry per account in the operating system's keychain (Keychain, Credential Manager, libsecret, Android Keystore), named by the account key. Tokens never go in files or logs.
- **Caches, sync state, thumbnails, offline files and the search index:** one directory per account key. No shared database across accounts, and no cross-account deduplication.
- **Realtime and notifications:** one event stream per account. Notifications show which account they belong to, and are muted for signed-out accounts.
- **Switching:** an account picker always shows the server name and address. Sharing and uploads into another account always go through an explicit choice.
- **Signing out** revokes the token on the server, then deletes that account's keychain entry, caches and sync state, after warning about unsynced changes.
- **Certificates:** HTTPS only, with system trust and no "accept anyway" for the token. A self-signed server may be pinned on first use after the person confirms its fingerprint; if the certificate then changes, the app stops until they confirm again.

## Consequences

- Any sign-in method a server adds works in every app without app updates.
- The acceptance test runs two independent installations (separate databases) with an app signed in to each. Tokens, poll tokens and content never work across them.
- App-side rules are requirements for CLOUD-40 and CLOUD-45; they're listed there.
