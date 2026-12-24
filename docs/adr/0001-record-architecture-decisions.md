# ADR-0001: Record architecture decisions

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-10

## Context

Keepbox is an open-source project meant to attract outside contributors and
support customers. Design reasoning that lives only in chat logs or in one
person's head is lost to them.

## Decision

We will record every significant architectural choice as a short Markdown ADR
in `docs/adr/`, numbered sequentially, using `0000-template.md`. ADRs are
immutable once Accepted; a changed decision gets a new ADR that supersedes the
old one. Each ADR links the Planner task that motivated it.

"Significant" means: hard to reverse, affects more than one package, changes a
public contract (API, storage layout, event schema, license), or affects
security boundaries.

## Consequences

- Contributors can learn _why_ the system looks the way it does.
- Pull requests that change a recorded decision must include a superseding ADR.
- `docs/adr/README.md` is the index and must be updated with each new ADR.
