# Installing Keepbox

Pick the way that fits the machine:

| Where                                                                             | How                                                                                        |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| A Linux server or VM: Debian 12/13, Ubuntu 22.04+, Fedora 42+, RHEL/Rocky/Alma 9+ | [`linux/`](linux/README.md): `keepbox-install.sh`                                           |
| Proxmox VE                                                                        | [`proxmox/`](proxmox/README.md): makes an LXC container and runs the Linux installer in it |
| An LXC/Incus container elsewhere                                                  | [`linux/`](linux/README.md), inside the container                                          |
| Anything with Docker: other distributions, Synology, Unraid, TrueNAS, a VPS       | [`docker/`](docker/README.md): Docker Compose                                              |

Both the Linux installer and Docker Compose run the same pieces: Keepbox's api,
worker and web app, PostgreSQL 18 with pgvector, Valkey, ffmpeg, Collabora Online
for office documents, and Caddy in front. Machines with amd64 or arm64 CPUs both work.

A release is made with `deploy/release.sh`: a tarball of the source, plus the
installer scripts. `deploy/publish.sh` signs one and, with `--publish`, uploads it
to GitHub and puts the installer and the signed release list on keepbox.cloud,
where installers and the built-in updater (Admin → Updates) find it. Docker
Compose builds from a checkout (or an unpacked release) instead.
