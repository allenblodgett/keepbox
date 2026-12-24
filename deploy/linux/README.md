# Keepbox on a Linux machine

`keepbox-install.sh` installs Keepbox and everything it needs on one machine: a
physical server, a VM, a cloud VPS, or an LXC/Incus container. It needs systemd and one of:

| Distribution                                     | Notes                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------- |
| Debian 13 (trixie), Debian 12 (bookworm)         | Debian 12 has no Valkey package: Redis is used, which is compatible     |
| Ubuntu 24.04, 22.04 and newer                    | needs the `universe` repository (on by default); Redis before 25.04     |
| Fedora 42+                                       |                                                                         |
| RHEL, Rocky Linux, AlmaLinux, CentOS Stream 9/10 | adds EPEL and CodeReady Builder; on RHEL itself, a subscription for CRB |

on amd64 or arm64. Collabora Online (editing office documents in the browser)
only has amd64 packages for the dnf distributions; on arm64 Fedora/RHEL the rest
installs without it. Anything else (Alpine, Arch, openSUSE, no systemd): use
[Docker Compose](../docker/README.md).

What it installs, from the distribution where it can and the projects' own
repositories where it must:

| Piece                    | From                                                                        |
| ------------------------ | --------------------------------------------------------------------------- |
| Node.js 24               | NodeSource                                                                  |
| PostgreSQL 18 + pgvector | PostgreSQL's repository (PGDG); Fedora's own when PGDG has no build for it  |
| Valkey (or Redis)        | the distribution (EPEL on RHEL-likes)                                       |
| ffmpeg                   | the distribution; RPM Fusion on Fedora/RHEL (their own builds lack H.264)   |
| Caddy                    | the distribution; Caddy's repository (Cloudsmith, or COPR) when it has none |
| Collabora Online (CODE)  | Collabora's repository; `--no-office` leaves it out                         |

It also opens ports 80 and 443 when firewalld or ufw is on, and on SELinux
systems lets Caddy connect to Keepbox's local ports (`httpd_can_network_connect`).

## Install

As root, straight from the website (the latest release, its signature checked):

```sh
curl -fsSL https://keepbox.cloud/install.sh | sudo bash -s -- install
# or with a domain that points here (Caddy gets a certificate):
curl -fsSL https://keepbox.cloud/install.sh | sudo bash -s -- install --url https://cloud.example.com
```

Or from a release you made yourself (`deploy/release.sh`): copy
`dist/keepbox-<version>.tar.gz` and `dist/keepbox-install.sh` over and run
`./keepbox-install.sh install --release keepbox-<version>.tar.gz`.

It takes about 10 minutes (mostly dependencies and the web build) and prints the
address. Open `<address>/setup` to create the first administrator. Give files
(`/var/lib/keepbox/storage`) their own disk or volume if you can: mount it there
before installing.

Behind another reverse proxy that already serves 443, add `--behind-proxy`:
Caddy stays on plain HTTP port 80 and trusts the forwarded scheme and client
address from private networks. The proxy must pass WebSockets (the office
editor) and not buffer or limit request bodies (uploads of any size) or
responses (live updates).

In an LXC container, turn nesting on (systemd needs it). On Proxmox VE,
[`keepbox-ct.sh`](../proxmox/README.md) does that and the rest for you.

## Running it

```sh
keepbox-install.sh status
keepbox-install.sh set-url https://cloud.example.com   # new address; https gets a certificate
keepbox-install.sh set-url https://cloud.example.com --behind-proxy
keepbox-install.sh update              # the latest release from keepbox.cloud
keepbox-install.sh update --release /root/keepbox-<new>.tar.gz
keepbox-install.sh check-update
keepbox-install.sh auto-update on      # or off
journalctl -u keepbox-api -u keepbox-worker -u keepbox-web -f
```

`update` builds the new release next to the running one, stops Keepbox, migrates
the database, switches over and checks it answers. If it doesn't, it switches
back (database changes stay: migrations only ever add). The last three releases
are kept in `/opt/keepbox/releases`.

### Updates from the web app

Admin → Updates shows the installed and latest release and has an Update now
button and an automatic-updates switch. The web app runs as the `keepbox`
account and can't update anything itself: it leaves a request file in
`/var/lib/keepbox/update-requests/`, and `keepbox-updater.path` starts
`keepbox-updater.service` (root), which runs `keepbox-install.sh update` and
reports to `/var/lib/keepbox-updater/` (status and the last update's log).
Only whether a request file exists counts, and the updater only ever installs
the latest release named in the list on keepbox.cloud, after checking its
signature (`RELEASE_KEY` in the installer) and the tarball's checksum. An
update through the website also brings the installer itself up to date first.

`keepbox-update-check.timer` looks for a new release once a day: one HTTPS
request to keepbox.cloud that carries nothing about the server. With automatic
updates on, it installs what it finds. To stop the check:
`systemctl disable --now keepbox-update-check.timer`.

Settings are in `/etc/keepbox/keepbox.env` (secrets included, readable only by
root and Keepbox). After changing it: `systemctl restart keepbox.target`.

| Path                      | What                                             |
| ------------------------- | ------------------------------------------------ |
| `/opt/keepbox/current`     | the running release (a link into `releases/`)    |
| `/var/lib/keepbox/storage` | files (mount a volume here)                      |
| `/var/lib/keepbox/models`  | face recognition models                          |
| `/var/lib/keepbox/cache`   | thumbnails (rebuildable)                         |
| `/etc/keepbox/keepbox.env`  | settings and secrets                             |
| `/etc/caddy/Caddyfile`    | written by the installer (`set-url` rewrites it) |

If the first install stopped partway (after writing `/etc/keepbox/keepbox.env`),
run `keepbox-install.sh configure` to finish: it keeps the secrets and does the rest.

Back up PostgreSQL (`pg_dump keepbox`) and the storage folder, or the whole
machine/container with your hypervisor's backups.

### Moving files in

`scripts/import-folder.mjs` (in the release) copies a folder tree into a person's
Keepbox files through the API, with an access token they create under Settings →
Access tokens (`files:write`). Re-running it skips what's already there.

```sh
node scripts/import-folder.mjs --server https://keepbox.example.com --token <token> \
  --into "From ownCloud" /path/to/exported/files
```

## Tested

On 2026-11-27, full installs in systemd containers on arm64, each followed by
creating the first administrator, an upload and download, the worker's health
check, ffmpeg's H.264 encoder and (where installed) the office server:

| Distribution  | Key-value store | PostgreSQL 18 from | Office server |
| ------------- | --------------- | ------------------ | ------------- |
| Debian 13     | Valkey          | PGDG               | yes           |
| Debian 12     | Redis           | PGDG               | yes           |
| Ubuntu 24.04  | Redis           | PGDG               | yes           |
| Ubuntu 22.04  | Redis           | PGDG               | yes           |
| Rocky Linux 9 | Valkey (EPEL)   | PGDG               | no (arm64)    |
| AlmaLinux 10  | Valkey (EPEL)   | PGDG               | no (arm64)    |
| Fedora 43     | Valkey          | Fedora             | no (arm64)    |

`update` was also run on Debian 13: it writes the same systemd units as before.
Not yet run on amd64 RHEL-likes (where Collabora's rpm packages apply), on RHEL
itself, or with SELinux enforcing on a real machine. Proxmox VE (Debian 13
container) runs in production.
