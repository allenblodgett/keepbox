# Keepbox with Docker Compose

For any machine with Docker and Compose v2: distributions the
[Linux installer](../linux/README.md) doesn't cover, NAS systems (Synology,
Unraid, TrueNAS), or when you'd rather keep everything in containers.

| Service    | Image                    | What for                                          |
| ---------- | ------------------------ | ------------------------------------------------- |
| `caddy`    | `caddy:2.10`             | the front door on ports 80/443                    |
| `api`      | `keepbox:local` (built)  | Keepbox's API                                     |
| `worker`   | `keepbox:local`          | thumbnails, faces, readable folders, email        |
| `web`      | `keepbox:local`          | the web app                                       |
| `migrate`  | `keepbox:local`          | brings the database up to date, then exits        |
| `postgres` | `pgvector/pgvector:pg18` | the database                                      |
| `valkey`   | `valkey/valkey:8-alpine` | job queues                                        |
| `office`   | `collabora/code`         | editing Word, Excel and PowerPoint in the browser |

## Install

From a checkout of the repository (or an unpacked release):

```sh
cd deploy/docker
./setup.sh https://cloud.example.com     # or no address: http://<this machine's IP>
docker compose up -d --build
```

The first build takes several minutes (dependencies and the web app). Then open
`<address>/setup` to create the first administrator.

- `setup.sh` writes `.env`: the address and fresh secrets. Running it again keeps the
  secrets and changes only the address; then `docker compose up -d`.
- An `https://` address gets a certificate from Let's Encrypt: ports 80 and 443 must reach this machine.
- Behind another reverse proxy that terminates TLS: `./setup.sh https://cloud.example.com --behind-proxy`
  and forward to this machine's port 80. Set `HTTP_PORT=8080` in `.env` if 80 is taken.
- Files are in the `keepbox-data` volume. For a folder on the host, set `KEEPBOX_DATA=/tank/keepbox`
  in `.env` and `chown -R 1000:1000 /tank/keepbox` (the image runs as uid 1000).
- **Installed before the rename (as Nuvola)?** Copy the old volume once, then remove it:
  `docker compose down && docker volume create docker_keepbox-data && docker run --rm -v docker_nuvola-data:/from -v docker_keepbox-data:/to alpine cp -a /from/. /to/`
  (the prefix is your Compose project name). A `KEEPBOX_DATA` folder needs nothing: rename `NUVOLA_DATA` to `KEEPBOX_DATA` in `.env`.
- No office server: `docker compose up -d --scale office=0`.

## Running it

```sh
docker compose ps
docker compose logs -f api worker web
git pull && docker compose up -d --build     # update: build, migrate, restart
```

Back up the `postgres` volume (or `docker compose exec postgres pg_dump -U postgres keepbox`)
and the files (`keepbox-data` or your `KEEPBOX_DATA` folder).
