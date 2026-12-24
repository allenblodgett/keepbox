# ADR-0046: Sharing rules for personal and team spaces

- **Status:** Accepted
- **Date:** 2026-11-23
- **Planner:** CLOUD-66
- **Amends:** [ADR-0018](0018-sharing-links-webdav-import-export.md) (who may share, and when links work)

## Context

Until now, anyone with the editor role on an item could share it with people
and groups and make public links for it, anywhere. The only control was
`PUBLIC_LINKS_ENABLED`, which turns links off for the whole installation.

Allen wants:

- Administrators to decide whether personal files can be shared, and whether team spaces may share at all.
- Team-space owners to add their own limits within the administrators' rules.
- Sharing to start off in a new team space, and come on only when an owner turns it on.
- No way for anyone to override the personal-files rule.

## Decision

### Two kinds of sharing, each with its own switches

| Kind     | What it covers                                  | Grant principal   |
| -------- | ----------------------------------------------- | ----------------- |
| `shares` | Sharing with people and groups (`authz.grants`) | `user` or `group` |
| `links`  | Public links (`sharing.links`)                  | `link`            |

Team-space membership isn't sharing. Members always see everything in their
space, whatever these switches say.

### Who sets what

- **Administrators**, in Admin → Sharing (`admin.instance`):
  - `personal_links` and `personal_shares`: final for every personal space.
  - `team_links` and `team_shares`: the most any team space may allow.
  - All four default to on, so upgrading changes nothing for personal files.
- **Team-space owners and administrators**, in space settings (`authz.space_sharing.links` and `.shares`):
  - Each switch starts off in a new team space.
  - It can be turned on only while the administrators allow that kind for team spaces.
  - Turning one off is always allowed.
- **Personal spaces** have no switches of their own.
- `PUBLIC_LINKS_ENABLED=false` still turns off every link, whatever the rules say.

So sharing of a kind works in a space when:

- **Personal space:** the administrators' personal switch for that kind is on.
- **Team space:** the administrators' team switch is on **and** the space's own switch is on.

`authz.sharing_allows(space, principal_type)` computes this.

### Off means paused, not deleted

Turning a switch off pauses the shares and links it covers. Turning it back on
restores them. Nothing is deleted, so an administrator can turn sharing off
during an incident without destroying everyone's shares.

To make this hold everywhere without changing each access check:

- **Grants carry their space.** `authz.grants.space_id` is always filled in by the `grants_set_space` trigger, from the resource itself. Nodes can't change space, so the value can't go stale.
- **Row-level security hides paused grants.** The `grants_select` policy now also requires `authz.sharing_allows(space_id, principal_type)`.
  - Every check that reads grants as the caller goes through that policy, so all of them honor the rules unchanged: `has_grant`, `my_granted_ids`, `effective_role`, the content policies, and link visitors.
- **System-context readers filter paused grants themselves.**
  - `authz.users_with_access`, used for notifications and realtime, does so.
  - `listAccess` still shows paused grants, flagged `suspended`, so owners can see and remove them.
- **Upload-only links have no grant**, so link resolution also checks the rule. A paused link returns the same 404 as a revoked one.
- **Clients re-check access when a rule changes.** Changes to `authz.space_sharing` or to the admin switches publish the `access` realtime event.

`authz.space_sharing` has a row for every space, created by a trigger on
`authz.spaces`. It is readable by everyone because the grants policy runs as
the caller, and a person shared into a team space can't read that space's
`authz.spaces` row. It holds only switches. Writes are system-only, through
the engine.

### Enforcement when sharing

- `grantAccess` refuses with `403` and a reason when `shares` is off for the resource's space.
- `ShareLinks.create` does the same when `links` is off.
- `GET /sharing/policy?nodeId=` (or `albumId=`) tells the share dialog which kinds are available, and why not.
- Revoking a paused share or link is always allowed.

### Upgrade

The migration turns on each existing team space's switch only where it was
already in use: active links for `links`, user or group grants for `shares`.
Nothing shared before the upgrade stops working. Every other team space
starts off, like a new one.

## Consequences

- Administrators can stop personal files leaving their owners in two clicks, and undo it just as easily.
- Team spaces are private by default. Owners opt in to sharing outside the space.
- Every grant row reads a small table during row-level security checks. Grants are few per principal, so the cost is small. `grants_space_idx` supports the per-space lookups.
- Clients that don't know these rules (the iOS, Android and Windows apps) get a `403` with a readable reason when sharing isn't allowed. They don't hide the option ahead of time yet.
- Pages still can't be shared outside their space ([ADR-0045](0045-pages.md)).
