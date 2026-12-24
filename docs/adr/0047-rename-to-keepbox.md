# ADR-0047: Renamed from Nuvola to Keepbox

- **Status:** Accepted
- **Date:** 2026-12-24
- **Planner:** CLOUD-63 (follow-up)

## Context

The product was named Nuvola on 2026-11-20. Before a public release it turned
out the name was taken. Allen chose **Keepbox**, and a new mark to go with it:
a box whose lid tips open on its hinge ("Lifted lid"). It replaces the cloud
with a house or camera cut out.

The old name was everywhere: user-facing text, package and type names, bundle
and application IDs, the installer's paths and services, and the folder each
storage pool keeps its data in. Some of those are part of installations that
already exist, so a find-and-replace alone would have broken them.

## Decision

- **Everything is renamed**: text, `@keepbox/*` packages, types, Swift, Kotlin
  and .NET namespaces, folders, and every bundle, application and package ID
  (`com.allenjblodgett.keepbox.*`, App Group `group.com.allenjblodgett.keepbox`).
  Apps from before the rename are separate apps to the stores and the OS; they
  were only in testing, so nobody migrates from them. Each needs signing in once.
- **The mark** is drawn from one definition by `docs/brand/make-icons.mjs`, which
  writes every platform's icons. Files is the plain box; Photos adds a lens.
- **Existing installations keep working without any manual step:**
  - _Storage pools._ A pool's data folder `.nuvola/` is renamed to `.keepbox/`
    the first time the pool is opened (same disk, so instant), and a `.nuvola`
    symlink is left so a rollback to an older release still finds its data.
    A folder from before the rename can be reattached like any other.
  - _The Linux installer._ The first `update` on a machine installed as Nuvola
    carries it over: it renames the system account (same uid and gid), the
    database and its role (password unchanged), moves `/opt/nuvola`,
    `/var/lib/nuvola` and `/etc/nuvola` and leaves symlinks at the old paths,
    renames `NUVOLA_*` settings, and replaces the services. If a disk is mounted
    inside `/var/lib/nuvola` (a Proxmox mount point, which can't follow a
    symlink), the data stays there and the new path points to it; the installer
    prints how to finish later. `QUEUE_PREFIX` keeps its old value so queued
    jobs still run.
  - _The installation's name._ Migration 0053 renames it to Keepbox if it was
    still the old default.
- **Not renamed:** applied database migrations (they are history), and old
  release archives.

## Consequences

- One sign-in per device after installing the new apps. The old test apps can
  be deleted.
- The App Store Connect records for the new bundle IDs are new apps; the old
  records stay as they are.
- Docker Compose installs have a new volume name (`keepbox-data`); an existing
  `nuvola-data` volume needs copying once (deploy/docker/README.md).
