# ADR-0039: Extensions — sandboxed web apps with declared extension points

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-7, CLOUD-55

## Context

Nextcloud's apps are PHP code running inside the server: powerful, but they can break upgrades, see everything, and need server access to install. We want people to add editors, actions and panels **without core forks and without running third-party code on the server**.

## Decision

- **An extension is a web app on its own origin**, described by a manifest (version 1, `@keepbox/contracts` `ExtensionManifestSchema`).
  - **Contributions:** `fileHandlers` ("Open with…", full screen), `itemActions` (menu, dialog, optionally several items) and `sidebarPanels` (details tabs).
  - Contribution URLs must stay on the manifest's origin, and that origin must not be Keepbox's.
- **Lifecycle:** administrators install by manifest URL (Administration → Extensions) after reviewing what it adds and asks for.
  - Manifests are fetched through the webhook SSRF guard (`fetchJson`). Private addresses are allowed only when the administrator ticks "on my own network".
  - Turn off and on, update (re-fetch the manifest), and remove are all audited.
- **Identity:** each extension gets an OAuth client of registration `extension` (ADR-0037), with no redirect addresses or secret.
  - The first time an extension asks for a token, Keepbox shows the person an approval prompt **in Keepbox's own UI**, over the frame. Approving creates an ordinary grant: it's listed under Connected apps and can be disconnected.
  - Tokens are one-hour `oauth` sessions with the manifest's scopes. The host page fetches them on request (`/api/v1/auth/extensions/:id/token`); there are no refresh tokens.
  - An update that adds scopes, turning an extension off, or removing it ends everyone's grants.
- **Sandbox:** frames use `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads"`. `allow-same-origin` is safe only because the origin is never Keepbox's. Frames also get `referrerpolicy=no-referrer`.
  - Item details reach the extension through messages, never in URLs.
- **Protocol:** `postMessage` with `cloud: 1`, plus an SDK at `/extensions/sdk/v1.js` (ready, getToken, api, close, toast, refresh).
  - The host checks `event.source` and `event.origin`, and sends only to the extension's origin. The SDK pins the first origin that speaks for its parent.
- **API reachability:** `/api/v1` sends `Access-Control-Allow-Origin: *` without credentials and answers preflights.
  - The Origin (CSRF) check now applies only to cookie-authenticated requests. Bearer tokens can't be forged cross-site.
- **Compatibility:** manifest v1, SDK v1 and the protocol only gain fields. Documented in `docs/extensions.md`, with a full example in `examples/extensions/word-count`.

## Consequences

- No third-party code runs on the server. A broken extension breaks only its own frame.
- Extensions are limited to the public API and the person's approved scopes. Capabilities beyond that need new API endpoints, not plugins.
- Future extension points: Photos actions, new-file templates, and per-group availability.
