# ADR-0038: An MCP server for AI assistants

- **Status:** Accepted
- **Date:** 2026-11-20
- **Planner:** CLOUD-7, CLOUD-54

## Context

People want AI assistants (Claude, ChatGPT, IDE agents) to work with their files and photos without uploading copies elsewhere. The Model Context Protocol is how assistants connect to tools. Remote servers use Streamable HTTP and OAuth 2.1, which ADR-0037 provides.

## Decision

### Server

- **The official MCP TypeScript SDK** (`@modelcontextprotocol/sdk`, pinned). It handles the transport and protocol-version negotiation, so spec updates are a version bump. The tests use its client, so they prove that real clients can talk to us.
- **`/mcp` on the API, stateless:**
  - Each request is authenticated and gets a fresh server with JSON responses (no SSE, no session IDs). Any API instance can answer, with nothing to share between them.
  - `GET` and `DELETE` answer 405, as stateless servers do.
  - `/mcp` must route to the API: the dev web server proxies it, and the production proxy (CLOUD-8) will too.

### Signing in

- `/.well-known/oauth-protected-resource/mcp` (RFC 9728) names this installation as the authorization server.
- A request without a valid token gets `401` with `WWW-Authenticate: Bearer resource_metadata=…`. That's how clients find the OAuth flow.
- **Accepted tokens:** OAuth tokens bound to `${PUBLIC_URL}/mcp` (RFC 8707), or personal access tokens, which suit IDE agents configured with a header.
  - Cookies are never accepted, so a website can't use someone's session cross-site.
  - API-bound OAuth tokens are refused here, and MCP-bound tokens are refused by `/api/v1`.

### Tools

- **Tools call the regular API in-process with the caller's own token** (`app.inject`).
  - Authorization, row-level security, validation, the scope table and notifications are exactly the API's. There's no second implementation to keep in sync.
  - Because MCP-bound tokens are refused by `/api/v1`, these internal calls carry a per-process random secret header that only this process knows.
- **Only tools the token's scopes allow are offered:**

  | Scope            | Tools                                                                      |
  | ---------------- | -------------------------------------------------------------------------- |
  | `files:read`     | `list_spaces`, `list_folder`, `search_files`, `get_file_info`, `read_file` |
  | `files:write`    | `create_folder`, `write_text_file`, `move_or_rename`, `move_to_trash`      |
  | `photos:read`    | `search_photos`, `view_photo`                                              |
  | `comments:read`  | `list_comments`                                                            |
  | `comments:write` | `add_comment`                                                              |
  | `activity:read`  | `recent_activity`                                                          |
  - Calling a tool that wasn't offered fails. Even if it didn't, the API's scope check would still refuse it.
  - Tools carry read-only, destructive and idempotent annotations.

- **Safe defaults:**
  - `write_text_file` fails if the name is taken, unless asked to save a new version or keep both. Older versions stay restorable.
  - Deleting means moving to the trash. Nothing is deleted for good.
  - `read_file` returns text up to 200 KB and images up to 5 MB. Other files return details and a link.
  - Results include links into the web app.
- **Audit:** every call is logged (`mcp.tool_called`) with the tool, the app and the item IDs, never contents.
- **Name search** (`GET /api/v1/files/search`, with a `pg_trgm` index) was added for `search_files` and is available to the web app and API clients too. Full-text search inside documents is future work.

### Discovery

- The discovery document carries `mcpUrl`.
- Account → Security → Connected apps shows the address to paste into an assistant, and lists connected assistants with Disconnect.

## Consequences

- Assistants that run in the cloud (claude.ai, ChatGPT) can only reach installations available on the internet. Desktop assistants and IDE agents can reach local ones.
- New tools come with their scope and a test. Because they call the API, they need no new authorization code.
- Reading office documents and PDFs as text needs text extraction, which comes later with full-text search.
