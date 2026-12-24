# ADR-0045: Pages: a wiki for each space (web only)

- **Status:** Accepted
- **Date:** 2026-11-22
- **Planner:** CLOUD-65

## Context

Allen wants a light wiki for team spaces: a home page, how-tos, plans, and notes that link to the space's files. The model is SharePoint pages and Notion, but without a site builder. It is web only, as in SharePoint. A mobile app can come later if people ask for one.

Two decisions were open:

- where a page lives;
- which editor to use.

## Decision

### Pages are database records, exported as Markdown or HTML

Each page is a row in `pages.pages`. Its body is the editor's document (ProseMirror JSON) in a `jsonb` column, with its plain text alongside for search.

- **Why not Markdown files in the space?** Live embeds of files, folders and albums, tables, checklists and callouts don't survive a round trip through Markdown. Sync clients would also fight over files that people edit in the browser.
- **Portability:** any page downloads as Markdown (CommonMark with GitHub tables and task lists) or as a standalone HTML document. Embeds become links back to Keepbox.

### Access follows the space

Pages have no grants of their own:

- viewers read;
- commenters also comment;
- editors write, move, trash and restore;
- the same holds in personal spaces.

How it's built:

- Row-level security uses `authz.has_space_role` (migration 0050).
- `authz.effective_role('pages.page', id)` returns the page's space role, so comments, mentions and realtime work through the existing machinery.
- `pages.page` is a resource type, but not a grantable one.
- For API tokens, `/pages` uses the same scopes as `/files`. A space's pages are its content.

### Editor: Tiptap (MIT, on ProseMirror)

Tiptap 3 is pinned at an exact version, 3.32.2. Every package used is MIT-licensed, which is compatible with the AGPL (ADR-0012).

The page schema:

- headings 1–3, paragraphs, bold, italic, strike and code;
- links;
- bulleted, numbered and check lists;
- quotes, callouts, code blocks and dividers;
- tables;
- images;
- three Keepbox embeds: `keepboxFile`, `keepboxFolder` and `keepboxAlbum`.

Each embed stores only an ID. It is loaded as the reader, so someone who can't see the item sees "not available" instead of it.

The server trusts nothing it is sent. `cleanDoc` checks the shape and the size (at most 2 MB). It drops `href` and `src` values that aren't `http(s)`, `mailto`, `tel`, a same-site path or `#`. It also extracts the text for search.

### Saving: autosave with revisions, not live co-editing (yet)

- The browser saves about a second after typing stops. Each content save names the revision it was made from.
- A save from an older revision gets 409, and nothing is overwritten. The editor then offers "Copy my text" and "Load their version".
- Title and icon changes don't move the revision. Renaming never conflicts with someone typing.
- Others see changes live through the realtime channel (ADR-0026), on the topics `page:<id>` and `pages:<space>`. Presence avatars show who else has the page open.
- Live co-editing (Yjs, MIT) can replace this later without changing how pages are stored.

### History, trash and the home page

- **History:** one person's saves within ten minutes count as one version, so the history shows editing sessions. Restoring a version is a new save, so nothing is lost.
- **Trash:** a trashed page takes its subpages with it, and they come back together. Deleting for good works only from the trash.
- **Home page:** at most one per space, enforced by a partial unique index. `GET /spaces` returns `homePageId`, and the web sidebar opens a team space on its home page when it has one.

### Activity and compatibility

- Page events go into `activity.events` with kind `page`: created, updated, renamed, moved, trashed, restored, deleted and commented.
- Released iOS builds decode an activity item's kind strictly as file or folder. So `GET /activity` includes page events only with `pages=true`, and the web app asks for them.

## Consequences

- No new service and no new process. Pages use the API, Postgres, the realtime hub and the comments module that already exist.
- Native apps are unaffected. If pages come to mobile, they can render the same JSON with the same rules.
- Two people typing in the same page at once is handled safely, but not smoothly: the second one has to reload. Live co-editing is the natural next step if that turns out to be common.
