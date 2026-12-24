# Building Keepbox extensions

Extensions add features to Keepbox without changing Keepbox itself. An extension is a small **web app on its own site**. A **manifest** says what it adds to Keepbox and what it needs. An administrator installs it from the manifest's address, and each person approves it the first time they use it.

A complete example covering every extension point is in [`examples/extensions/word-count`](../examples/extensions/word-count).

## What an extension can add

| Extension point | Where it appears                                                     | How it's shown                        |
| --------------- | -------------------------------------------------------------------- | ------------------------------------- |
| `fileHandlers`  | **Open with …** in a file's menu, for matching types                 | Full screen, under Keepbox's title bar |
| `itemActions`   | The item menu, for files, folders or both (optionally several items) | A dialog                              |
| `sidebarPanels` | A tab in an item's details sidebar                                   | The sidebar                           |

## The manifest

Serve it as JSON, for example at `https://ext.example.com/markdown/manifest.json`:

```json
{
  "manifestVersion": 1,
  "id": "com.example.markdown",
  "name": "Markdown editor",
  "version": "1.4.0",
  "description": "Edit Markdown with a live preview.",
  "publisher": { "name": "Example Inc.", "url": "https://example.com" },
  "scopes": ["files:read", "files:write"],
  "contributes": {
    "fileHandlers": [
      {
        "id": "edit",
        "title": "Markdown editor",
        "extensions": ["md", "markdown"],
        "mimeTypes": ["text/markdown"],
        "url": "editor.html"
      }
    ],
    "itemActions": [
      {
        "id": "pdf",
        "title": "Export to PDF",
        "appliesTo": "files",
        "multiple": true,
        "url": "export.html"
      }
    ],
    "sidebarPanels": [
      { "id": "outline", "title": "Outline", "appliesTo": "files", "url": "outline.html" }
    ]
  }
}
```

- **`id`:** reverse-domain and unique. It identifies the extension across updates.
- **`scopes`:** what it may do with a person's account, using the same names as access tokens. `admin` isn't available.
  - People see these on the approval prompt.
  - If an update asks for more scopes, everyone is asked again.
- **`url`s:** resolved against the manifest's address, and they **must stay on the manifest's origin**.
- **The origin:** must be different from Keepbox's own.
- **Limits:** up to 10 file handlers, 10 item actions and 5 panels. Ids use lowercase letters, digits and dashes.

## The SDK

Load the SDK from your Keepbox, or bundle a copy. It's one dependency-free file:

```html
<script src="https://YOUR-Keepbox/extensions/sdk/v1.js"></script>
<script type="module">
  const ctx = await cloud.ready();
  // ctx.items: the file(s) or folder(s) it was opened for
  // ctx.user, ctx.theme ('light' | 'dark'), ctx.apiBaseUrl
  const res = await cloud.api(`/files/${ctx.items[0].id}/content`);
  const text = await res.text();
</script>
```

| Call                    | What it does                                                                                              |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `cloud.ready()`         | Resolves with the context.                                                                                |
| `cloud.getToken()`      | An access token for the person (one hour, cached). The first time, Keepbox shows them the approval prompt. |
| `cloud.api(path, init)` | `fetch` against the [API](../apps/api/openapi/v1-surface.json) with the token; retries once on 401.       |
| `cloud.close()`         | Closes the full-screen view or dialog.                                                                    |
| `cloud.toast(text)`     | Shows a short message in Keepbox.                                                                          |
| `cloud.refresh()`       | Reloads the folder, after you changed files.                                                              |

The full API is described at `/api/v1/openapi.json` on any installation. Tokens reach only what the person allowed, and never more than the person can do. If the person refuses, `getToken()` rejects with `consent_denied`.

## The protocol (if you don't use the SDK)

Messages go through `window.postMessage`, and every message has `cloud: 1`.

1. **The extension** sends `{ cloud: 1, type: 'ready' }` to its parent.
2. **Keepbox** answers with `{ cloud: 1, type: 'context', context }`. Pin `event.origin` as Keepbox's origin and ignore messages from anywhere else.
3. **Requests:** `{ cloud: 1, type: 'request', id, method, params }`, where `method` is `getToken`, `close`, `toast` or `refresh`.
4. **Responses:** `{ cloud: 1, type: 'response', id, result }` or `{ …, error }`.

Keepbox only accepts messages from the extension's own frame and origin, and only sends to that origin.

## Security model

- **Sandboxed frame:** extensions run in a sandboxed frame on their own origin. They can't reach Keepbox's page, cookies or storage, and can't navigate it. They get scripts, forms, popups, downloads and their own storage.
- **Tokens only:** they never see a password or session. Each person approves an extension once, and the approval appears under **Security → Connected apps**, where it can be disconnected.
  - Turning an extension off, removing it, or an update asking for more scopes ends approvals.
- **CORS:** the API accepts Bearer tokens from any origin (CORS `*`, never with credentials), so extensions can call it directly. Cookie-authenticated requests from other origins are refused.
- **Installing:** administrators install extensions and see everything they declare first. Manifests are fetched with the same protections as webhooks: no private networks unless allowed, pinned DNS, and no redirects.

## Compatibility

Version 1 of the manifest, SDK and protocol is stable:

- Fields, methods and context properties are only ever added.
- A future version 2 would live beside version 1 (`manifestVersion: 2`, `/extensions/sdk/v2.js`).
- The API follows ADR-0009: `/api/v1` only grows, and a test refuses breaking changes.

So extensions never need a fork of Keepbox, and an extension written today keeps working.
