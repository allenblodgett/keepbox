# Architecture Decision Records

See [ADR-0001](0001-record-architecture-decisions.md) for the process, and
copy [the template](0000-template.md) for new records.

| #                                                      | Decision                                                           | Status              |
| ------------------------------------------------------ | ------------------------------------------------------------------ | ------------------- |
| [0001](0001-record-architecture-decisions.md)          | Record architecture decisions                                      | Accepted            |
| [0002](0002-single-instance-no-tenancy.md)             | One installation is one cloud — no server-side tenancy             | Accepted            |
| [0003](0003-monorepo-pnpm-turborepo.md)                | TypeScript monorepo with pnpm workspaces and Turborepo             | Accepted            |
| [0004](0004-modular-monolith-api.md)                   | Modular-monolith API with separately scalable workers and realtime | Accepted            |
| [0005](0005-postgres-data-ownership.md)                | PostgreSQL as system of record, schema-per-module ownership        | Accepted            |
| [0006](0006-jobs-and-events.md)                        | Transactional outbox + BullMQ on Valkey                            | Accepted            |
| [0007](0007-storage-adapters.md)                       | Pluggable blob storage — local and S3-compatible                   | Accepted            |
| [0008](0008-authorization-enforcement.md)              | Deny-by-default authorization enforced server-side                 | Accepted            |
| [0009](0009-api-versioning.md)                         | Versioned REST API, OpenAPI from Zod contracts                     | Accepted            |
| [0010](0010-realtime-collaboration-service.md)         | Separate realtime collaboration service                            | Proposed (CLOUD-27) |
| [0011](0011-deployment-topology.md)                    | Container-first deployment, Compose reference topology             | Accepted            |
| [0012](0012-open-source-license.md)                    | Project license: AGPL-3.0-or-later, DCO                            | Accepted            |
| [0013](0013-row-level-security.md)                     | Row-level security as defense in depth                             | Accepted            |
| [0014](0014-local-accounts-and-sessions.md)            | Local accounts and server-side sessions                            | Accepted            |
| [0015](0015-authorization-engine.md)                   | Authorization engine: roles, grants, inheritance, revocation       | Accepted            |
| [0016](0016-files-versions-trash.md)                   | File tree, immutable versions, trash and retention                 | Accepted            |
| [0017](0017-resumable-uploads-and-quotas.md)           | Resumable uploads and storage quotas                               | Accepted            |
| [0018](0018-sharing-links-webdav-import-export.md)     | Sharing, public links, audit, WebDAV and import/export             | Amended by 0046     |
| [0019](0019-storage-pools.md)                          | Storage pools and S3 providers                                     | Accepted            |
| [0020](0020-workspace-people-administration.md)        | Workspace, people and email administration                         | Accepted            |
| [0021](0021-media-library-model.md)                    | The media library model                                            | Accepted            |
| [0022](0022-media-processing-pipeline.md)              | Media processing pipeline                                          | Accepted            |
| [0023](0023-face-recognition.md)                       | Face recognition (People)                                          | Accepted            |
| [0024](0024-media-sharing-import-export-duplicates.md) | Album sharing, import, export and duplicates                       | Accepted            |
| [0025](0025-office-documents-via-wopi.md)              | Office documents through a WOPI office server                      | Accepted            |
| [0026](0026-realtime-channel.md)                       | Realtime channel: SSE fed by Postgres LISTEN/NOTIFY                | Accepted            |
| [0027](0027-comments-and-mentions.md)                  | Comments and @mentions                                             | Accepted            |
| [0028](0028-notifications.md)                          | Notifications in the app and by email                              | Accepted            |
| [0029](0029-activity-feed.md)                          | Activity feed recorded by database triggers                        | Accepted            |
| [0030](0030-presence-and-status.md)                    | Presence and personal status                                       | Accepted            |
| [0031](0031-oidc-single-sign-on.md)                    | Single sign-on with OpenID Connect                                 | Accepted            |
| [0032](0032-ldap-and-saml.md)                          | LDAP and Active Directory built in; SAML through a broker          | Accepted            |
| [0033](0033-client-accounts-and-isolation.md)          | Apps on several servers: discovery, browser sign-in, isolation     | Accepted            |
| [0034](0034-server-side-unzip.md)                      | Unzipping on the server, built in                                  | Accepted            |
| [0035](0035-access-tokens-and-api-compatibility.md)    | Scoped access tokens, service accounts, /api/v1 compatibility      | Accepted            |
| [0036](0036-webhooks.md)                               | Webhooks: signed, retried deliveries of what the owner can see     | Accepted            |
| [0037](0037-oauth-authorization-server.md)             | Keepbox as an OAuth 2.1 authorization server                       | Accepted            |
| [0038](0038-mcp-server.md)                             | An MCP server for AI assistants                                    | Accepted            |
| [0039](0039-extensions.md)                             | Extensions: sandboxed web apps with declared extension points      | Accepted            |
| [0040](0040-ios-apps.md)                               | iOS apps: two apps, one shared core, browser sign-in               | Accepted            |
| [0041](0041-readable-folder-pools.md)                  | Folder pools keep files under their real names                     | Accepted            |
| [0045](0045-pages.md)                                  | Pages: a wiki for each space (web only)                            | Accepted            |
| [0046](0046-sharing-rules.md)                          | Sharing rules for personal and team spaces                         | Accepted            |
| [0047](0047-rename-to-keepbox.md)                      | Renamed from Nuvola to Keepbox                                     | Accepted            |
| [0048](0048-signed-releases-and-updater.md)            | Signed releases from keepbox.cloud, and a built-in updater         | Accepted            |
