# ADR-0018: Sharing, public links, audit, WebDAV and import/export

- **Status:** Accepted (sharing, links, audit and zip downloads are built; WebDAV and import/export are design only). Who may share, and when, is amended by [ADR-0046](0046-sharing-rules.md).
- **Date:** 2026-11-19
- **Planner:** CLOUD-21

## Context

People need to share files with named users, with groups, through team
spaces, and with outsiders who have no account. Sharing is also the easiest
way to leak data by accident, so every share must be scoped, expiring,
revocable and audited. People moving from Nextcloud, ownCloud or a plain
disk also need a way in and a way out.

## Decision

### Who can be given access

| Mechanism        | How                                                                          | Built in |
| ---------------- | ---------------------------------------------------------------------------- | -------- |
| Team spaces      | Space membership with a role (ADR-0015)                                      | CLOUD-17 |
| Users and groups | `authz.grants` on a file or folder, inherited down the tree, optional expiry | CLOUD-17 |
| Public links     | `sharing.links` plus a grant whose principal is the link itself (below)      | CLOUD-21 |

A link is just another principal. A view link holds a `viewer` grant and an
edit link holds an `editor` grant, both with the link's expiry. As a result,
link visitors go through **exactly the same RLS policies** as signed-in users
(`withLink` sets `app.principal_ids` to the link id). Nothing on the public
path relies on separate "is this inside the shared folder" checks.

### Public links

- **Scopes:**
  - `view`: browse, preview and download.
  - `upload`: file drop. Visitors can add files but list nothing. Uploads run as the system into the link's folder only, and they never overwrite: a clash becomes `name (1)`.
  - `edit`: view plus upload.
- **Who can create them:** `upload` and `edit` work on folders only, and need the edit role. `view` needs share rights.
- **Token:** 32 random bytes, base64url, in the URL `/s/<token>`.
  - Only its SHA-256 is stored, so the link URL is shown once.
  - A database leak does not reveal working links.
  - Unknown, expired, revoked or trashed links all return the same 404.
- **Password:** optional, at least 4 characters, hashed with argon2id.
  - Opening the link returns a 12-hour HMAC session.
  - The session is bound to the link and to a password stamp, so changing the password ends existing sessions.
  - The session is sent as an `httpOnly`, `SameSite=Lax` cookie whose path is that one link's API prefix.
- **Rate limits:**
  - Password attempts: 20 a minute per link per address.
  - Browsing: 120 a minute per address.
- **Expiry:**
  - `PUBLIC_LINK_MAX_DAYS` (0 means no limit) caps every link's lifetime.
  - The UI pre-fills 30 days, or less if the cap is lower.
  - `PUBLIC_LINKS_ENABLED=false` turns public links off for the whole installation.
- **Revocation:** takes effect immediately. The link row is marked revoked and its grant is deleted in the same transaction, and every request re-checks both.
- **Preventing accidental exposure:**
  - The share dialog states plainly what anyone with the link can do.
  - Edit links show a warning.
  - Each link shows its access count.
  - Public pages send `noindex` and `no-referrer`.
  - Content is served with the same sandbox CSP, `nosniff`, CORP and attachment rules as signed-in downloads (`modules/files/serve.ts`).

### Audit

`audit.events` is **append-only**:

- RLS allows `INSERT` and `SELECT` only, and only for the system context.
- No update or delete policy exists, so even a compromised app role cannot rewrite history.

Recorded events:

- `share.granted` and `share.revoked`
- `link.created`, `link.revoked`, `link.opened`, `link.downloaded` and `link.uploaded`

Each event records the actor (a user or a link), the resource, details and the client IP. Admins read it at `GET /admin/audit`.

### Zip downloads

`GET /files/archive?ids=` (signed in) and `/public/links/:token/archive`
stream a zip:

- Built with yazl, store-only, so the length is known up front and the response has a real `Content-Length`.
- Read under the caller's own RLS, so a zip only contains what the caller could open file by file.
- Limited to 50 000 entries.
- Duplicate names are made unique.

### WebDAV (design, to be built with the sync client work)

- **Endpoint:** `/dav/files/<username>/…` for personal files and `/dav/spaces/<space>/…` for team spaces.
  - These follow Nextcloud's path layout, so existing clients and rclone's `nextcloud` vendor mode can point at it.
  - `/remote.php/dav/files/<user>/` redirects there for drop-in compatibility.
- **Authentication:** **app passwords** only (per-device, revocable, hashed; ADR-0013-style tokens).
  - Account passwords never work over WebDAV, because Basic auth cannot do TOTP.
- **Methods:**
  - `PROPFIND` (depth 0 and 1; `infinity` refused) and `GET`/`HEAD` with ranges.
  - `PUT`, streamed, with chunked v2 uploads mapped onto upload sessions (ADR-0017).
  - `MKCOL`, `MOVE`, `COPY` and `DELETE` (to the trash).
  - `LOCK`/`UNLOCK` as advisory locks with a timeout, which is enough for macOS Finder and Windows.
- **Properties:** ETag (the version's sha256), `getlastmodified`, `oc:fileid`, `oc:permissions` and quota.
- **Implementation:** a thin layer over `FilesService`, so RLS, versioning, quotas and trash behave exactly as they do in the web UI. There is no second storage path.

### Import and export (design)

- **Export:**
  - A per-user or per-space job writes a zip with the tree as-is plus `cloud-export.json`.
  - The JSON holds versions metadata, shares (as names and emails, not ids), links (without tokens) and timestamps.
  - The finished zip is delivered as a download link that expires.
  - Admins can export any space, and every export is audited.
- **Import from Nextcloud or ownCloud:**
  - Pulled over the source's WebDAV with an app password, so nothing has to be installed on the old server.
  - Folders and files keep their mtimes.
  - Shares are recreated by matching users and groups on email or name, and the import report lists anything it could not match.
  - Public links are **not** copied, because their tokens can't be read; the report lists them so owners can re-create them.
  - Imports resume from where they stopped and skip files whose size and mtime already match.
- **Import from a disk or zip:** the same job reads a local path or an uploaded archive.
- **Interoperability promise:** what goes in through WebDAV comes out the same through WebDAV and export: names, tree, bytes and mtimes. Versions and comments travel only in the Keepbox export format.

## Consequences

- Public access reuses the authorization engine, so fixes to RLS cover links too, and links can't see more than an equivalent user grant.
- Link URLs can't be shown again. Owners create a new link instead, which the UI explains.
- Turning a link off is instant, but files already downloaded are out of our hands. The audit trail at least shows when they were downloaded.
- WebDAV and import/export are specified but not built. They land with the sync and migration work.
