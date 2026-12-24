# Keepbox on Proxmox VE

`keepbox-ct.sh` makes a Debian 13 LXC container and runs the
[Linux installer](../linux/README.md) in it. Keepbox runs in that one container
with everything it needs inside:

| In the container         | What for                                                                    |
| ------------------------ | --------------------------------------------------------------------------- |
| Keepbox api, worker, web  | systemd units `keepbox-api`, `keepbox-worker`, `keepbox-web` (`keepbox.target`) |
| PostgreSQL 18 + pgvector | the database (`keepbox` role and database, never a superuser)                |
| Valkey                   | job queues                                                                  |
| ffmpeg                   | video thumbnails and playable copies                                        |
| Collabora Online (CODE)  | editing Word, Excel and PowerPoint files in the browser                     |
| Caddy                    | the front door on port 80 (and 443 with a domain)                           |

Files live in `/var/lib/keepbox/storage`, laid out readably (ADR-0041): one folder
per space, with Keepbox's own data in `.keepbox/`. Give it its own volume or a host
folder so it survives rebuilding the container.

There are two ways to install: a script on the Proxmox host that makes a ready
container, or a container template for creating containers in the web UI.

## 1. Make a release

On a development machine, from a clean checkout:

```sh
deploy/release.sh
# dist/keepbox-2026.11.20-7f9d220.tar.gz, dist/keepbox-ct.sh, dist/keepbox-install.sh
```

Copy the `dist/` files (the tarball, `keepbox-ct.sh`, `keepbox-install.sh`) to the Proxmox host (or host them on a website and
pass the tarball's URL). The container installs dependencies and builds the web
app itself, so the same release works on amd64 and arm64.

## 2a. Install with the host script

On the Proxmox VE host, as root:

```sh
curl -fsSLO https://keepbox.cloud/keepbox-ct.sh
bash keepbox-ct.sh --data-size 500
```

Without `--release` the container gets the latest release from keepbox.cloud
(its signature checked). With your own release: `./keepbox-ct.sh --release
keepbox-2026.11.20-7f9d220.tar.gz --data-size 500`.

That creates an unprivileged container (nesting on, starts at boot), gives file
storage its own 500 GB volume, installs everything (about 10 minutes, mostly
dependencies and the web build) and prints the address. Open `<address>/setup`
to create the first administrator.

Useful options (`--help` lists all of them):

- `--ip 192.168.1.50/24 --gw 192.168.1.1` for a static address; `--bridge`, `--vlan`.
- `--storage`, `--disk`, `--cores`, `--memory` (default 6 GB: the office server and face recognition want it).
- `--data-size GB` (+ `--data-storage`) for a new volume, or `--data-path /tank/keepbox` to use a folder on the host.
  The container is unprivileged, so its root is uid 100000 on the host: run `chown 100000:100000 /tank/keepbox` first.
- `--url https://cloud.example.com` when a domain points at the container; Caddy gets a certificate.

### Next to another cloud, behind an existing proxy

If a reverse proxy already serves port 443 (for ownCloud, say), give Keepbox its
own name and let that proxy forward it to this container's port 80:

```sh
./keepbox-ct.sh --release … --url https://keepbox.example.com --behind-proxy
```

Caddy then stays on plain HTTP and trusts the forwarded scheme and client address
from private networks. The proxy must pass WebSockets (the office editor) and
not buffer or limit request bodies (uploads of any size) or responses (live
updates). `keepbox-install.sh set-url https://… --behind-proxy` switches an
existing install.

## 2b. Build a template for the web UI

```sh
./keepbox-ct.sh --release keepbox-2026.11.20-7f9d220.tar.gz --make-template
```

This builds everything in a temporary container, strips its identity (machine
ID, SSH host keys, logs) and saves `local:vztmpl/keepbox-<version>_debian-13_amd64.tar.zst`.
Create containers from it under **Create CT → Template**, with **Unprivileged**
and **Nesting** on, 4 cores, 6 GB memory and a mount point at
`/var/lib/keepbox/storage` for files. On first boot, `keepbox-firstboot.service`
creates the secrets, database and address (from the container's IP), then
Keepbox starts; open `http://<container IP>/setup`.

## Running it

Inside the container (`pct enter <ctid>`) it's a Debian 13 machine installed with
the Linux installer: see [Running it](../linux/README.md#running-it) there for
`status`, `set-url`, `update`, settings and the layout. From the host, `pct exec`
doesn't have `/usr/local/sbin` on its path, so give the full path:
`pct exec <ctid> -- /usr/local/sbin/keepbox-install.sh status`.

Back up the container with Proxmox's own backups (the data volume is included
with `backup=1`).

## Checking a new host

Running in production on a PVE 9.2 host since 2026-11-20 (`--behind-proxy`). On a
new host, check in this order:

1. `deploy/release.sh`, copy `dist/` to the host, `./keepbox-ct.sh --release … --data-size 20`.
   Expect the setup page at the printed address, then sign in, upload, open a photo.
2. **Collabora in an unprivileged container** is the most likely trouble spot:
   - The CODE apt repository (`https://www.collaboraoffice.com/repos/CollaboraOnline/CODE-deb`, packages `coolwsd code-brand`) on trixie.
   - coolwsd's jails need capabilities that unprivileged containers may refuse. If documents don't open, check `journalctl -u coolwsd`; options are `coolconfig set mount_jail_tree false`, or running coolwsd without capabilities (`security.capabilities`), whichever the installed version supports.
   - The installer replaces `<alias_groups>` in `/etc/coolwsd/coolwsd.xml` so only `http://127.0.0.1:4000` may open documents. Confirm the result, and that Admin → Office shows it connected.
3. `keepbox-install.sh set-url https://…` with a real domain (Caddy certificate, office still opens).
4. `--make-template`, then create an unprivileged container from it in the GUI and check first boot.
5. `keepbox-install.sh update` with a second release; and a failed update rolls back.
6. `--data-path` with a host folder (ownership note above); the readable folder copy appears there.
7. Restart the container: everything comes back on its own.
