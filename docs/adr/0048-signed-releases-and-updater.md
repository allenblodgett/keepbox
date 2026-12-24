# ADR-0048: Signed releases from keepbox.cloud, and a built-in updater

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

Installing meant making a release with `deploy/release.sh` and copying the
tarball and installer to the server; updating meant doing it again and running
`keepbox-install.sh update --release FILE` as root. Keepbox is now offered to
the public from keepbox.cloud, so people need to install with one command and
update without copying files, and administrators asked for an update button.

The web app runs as the unprivileged `keepbox` account. Updating needs root
(packages, systemd units, the database role), and it stops the web app partway
through.

## Decision

- **The website serves the installer and a signed release list.**
  `/install.sh`, `/keepbox-ct.sh`, `/releases/latest` (key=value: name, URL,
  sha256 of the tarball, the installer and the Proxmox script) and
  `/releases/latest.sig`. Tarballs are GitHub release assets. `deploy/publish.sh`
  builds, signs and (with `--publish`) uploads all of it.
- **Signatures use `ssh-keygen -Y sign`** (namespace `keepbox-release`): every
  supported distribution has OpenSSH, so no extra tool. The public key is in
  the installer and the Proxmox script (`RELEASE_KEY`); the private key stays on
  the release machine. The installer refuses a list with a bad signature and a
  download whose checksum doesn't match the list. `--release FILE` still takes
  a local tarball, unchecked: whoever runs it chose that file.
- **`curl -fsSL https://keepbox.cloud/install.sh | sudo bash -s -- install`**
  works: without `--release` the installer takes the latest release, and run
  through a pipe it fetches its own copy (checked against the list) to keep in
  `/usr/local/sbin`. `update` from the website first brings the installer up
  to date, then lets the new one do the update.
- **The updater is root's, the app only asks.** `keepbox-updater.path` watches
  `/var/lib/keepbox/update-requests/` (owned by `keepbox`). A file named `now`
  or `check` starts `keepbox-updater.service`, which runs the installer and
  writes status and the last log to `/var/lib/keepbox-updater/` (owned by root,
  readable by all). Only whether a request file exists counts, never its
  contents, and the updater only installs the release in the signed list, so a
  compromised app can at most ask for the official latest release early. Root
  never writes into a folder `keepbox` controls.
- **Admin → Updates** shows installed and latest release, Check now, Update
  now, an automatic-updates switch (the `auto` file) and the last log.
- **A daily check** (`keepbox-update-check.timer`, randomized within six hours)
  fetches the list: one HTTPS request that sends nothing about the server. It
  installs only with automatic updates on. It's on by default so admins learn
  about security fixes; `systemctl disable --now keepbox-update-check.timer`
  turns it off.
- Docker Compose and development servers don't update themselves; the page
  says so.

## Consequences

- Losing the signing key means existing installations accept no new release
  until their installer is replaced by hand: it must be backed up.
- Release names compare by day (`YYYY.MM.DD-commit`): a release from an earlier
  day is never offered, so the updater can't be used to downgrade.
- keepbox.cloud being down only delays updates; installations keep running.
