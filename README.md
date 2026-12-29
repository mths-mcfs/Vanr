# Vanr

Vanr is an open source workspace where people and AI agents work together: chat, wiki, databases, routines and connectors.

**Status:** early development, being opened up in stages.

## Monorepo architecture

See [ARCHITECTURE.md](ARCHITECTURE.md) for dependency boundaries, server domain layout, safety invariants and the web client structure.

Vanr is a Bun workspace (`bun@1.4.3`):

| Path | Responsibility |
| --- | --- |
| `apps/server` | HTTP/WebSocket API (Hono), Better Auth, Drizzle migrations on Postgres + pgvector (PGlite for local dev/tests), DBOS durable workflows, runner pairing, integrations and the agent runtime. |
| `apps/web` | React + Vite web client. The production build is served by the server from `WEB_DIST`. |
| `apps/runner` | Runner CLI and sandboxed agent executor, published as a single `vanr-runner.mjs` bundle that runs on Node.js 22+ or Bun. |
| `apps/desktop` | Electrobun native desktop shell (setup/pairing UI and embedded runner bundle). |
| `packages/engine` | Database schema and Drizzle migrations (`packages/engine/drizzle`), search, policies, sealing, runner protocol and runner update signing. |
| `packages/contract` | Shared API/data contracts, schemas and crypto primitives. |
| `packages/client` | Typed HTTP/realtime client and React hooks used by the web app and tests. |
| `packages/desk-runtime` | Runtime bridge used by the desktop app. |
| `packages/product` | Product metadata shared by server, runner, desktop and manifests. |
| `packages/ui` | Shared UI components, styles and component gallery (`bun run --cwd packages/ui gallery:build`). |
| `docker/` | Optional self-host sidecars (`docker-compose.extras.yml`), extras env example and `pgbackrest.conf.example`. |
| `.github/workflows/` | CI (`ci.yml`) and release packaging (`release.yml`). |

## Quickstart (local development)

Prerequisites: [Bun 1.4.3](https://bun.sh) and Node.js 22+ if you run the built runner bundle. Linux runner commands additionally need `bubblewrap` and `socat` (for example `sudo apt install bubblewrap socat`). The server uses embedded PGlite by default; no database is required for local development.

```sh
bun install --frozen-lockfile
```

### Server

```sh
bun run --cwd apps/server dev
```

The server listens on `PORT` (default `4400`) and writes local data to `DATA_DIR` (default `.data`). Without `DATABASE_URL` it uses PGlite under `.data/db`; set `DATABASE_URL=postgres://...` to use a real Postgres with pgvector. In development the fake model provider and localhost defaults are accepted; production settings are validated strictly by `apps/server/src/config.ts`.

Health check: `curl -fsS http://127.0.0.1:4400/api/v1/health`.

### Web

```sh
# Fake API on 127.0.0.1:4319 (Vite proxies /api to it by default)
bun run --cwd apps/web dev:api
bun run --cwd apps/web dev
```

To develop the web UI against the real server instead, set `VANR_API_URL=http://127.0.0.1:4400` when running `bun run --cwd apps/web dev`.

### Runner

```sh
bun run --cwd apps/runner build
node apps/runner/dist/vanr-runner.mjs version
```

### Desktop

```sh
bun run --cwd apps/desktop dev
bun run --cwd apps/desktop build
```

`electrobun build` packages the desktop app headless on Linux (no display server or external SDK required); signed/notarized macOS builds and update authorities are opt-in through `VANR_DESKTOP_CODESIGN`, `VANR_DESKTOP_NOTARIZE` and `VANR_DESKTOP_UPDATE_URL`.

### Checks

Before opening a change, run the same light checks as the repository instructions:

```sh
bunx biome ci .
bun run typecheck
bun test scripts/docker-deploy.test.ts
```

The full test suite, web build/tests (`apps/web`), Playwright end-to-end journeys and the Postgres-backed tests run in CI (`.github/workflows/ci.yml`). Root `bun test` skips `apps/web`; web tests run from `apps/web` with a DOM.

## Self-hosted deployment (Docker Compose)

Prerequisites: Docker with Docker Compose **2.24.0+** (required for `env_file.required: false`) and a TLS reverse proxy (Caddy, nginx, Traefik) that terminates HTTPS for `PUBLIC_URL`. The production server requires an `https://` `PUBLIC_URL` (session cookies are `Secure`) and a matching `TRUSTED_ORIGINS` list.

1. Create the environment file from `.env.example` and fill in the required values:

   ```sh
   cp .env.example .env
   ```

   Required values:

   - `POSTGRES_PASSWORD` — database password (use a URL-safe value; it is embedded in `DATABASE_URL` by Compose).
   - `BETTER_AUTH_SECRET` — at least 16 characters (for example generated with `openssl rand -hex 32`). This is also the HKDF master secret used to seal stored credentials and integration secrets; `apps/server/src/config.ts` has no separate `SECRETS_KEY` variable.
   - `PUBLIC_URL` — the public `https://` address people open.
   - `TRUSTED_ORIGINS` — comma-separated origins allowed to call the API (normally the same public origin).
   - `MAIL_PROVIDER` — `file` (default, writes mail to `DATA_DIR/mail`) or `resend` with `RESEND_API_KEY`.

2. Start the stack:

   ```sh
   docker compose up -d --build
   docker compose ps
   curl -fsS http://127.0.0.1:4400/api/v1/health
   ```

3. Put your reverse proxy in front of `127.0.0.1:4400` (the host port is configurable with `VANR_PORT`; it is bound to loopback only). If the proxy runs in another container or has a non-loopback peer address, set `TRUSTED_PROXIES` to the comma-separated proxy peer IPs so `X-Forwarded-For`/`X-Real-IP` are trusted.

4. Create the first account before opening public access. With `SIGNUP_OPEN=false` (the default), an empty installation still allows the **first** account to be created. Keep the reverse proxy restricted (bound to loopback/VPN or an IP allowlist) until you have created that first admin account, then expose it publicly. Leave `SIGNUP_OPEN=false` unless you want people to self-register afterwards.

What runs:

- `postgres` — pinned `pgvector/pgvector:0.8.6-pg18` image (same tag/digest as CI), persistent volume `vanr_data`/`postgres_data`, `pg_isready` healthcheck, password required from `.env`, no published port.
- `vanr` — built from `Dockerfile` (multi-stage, production dependencies only, runs as non-root user `bun`), waits for healthy Postgres, stores persistent data in `vanr_data:/data`, exposes `4400`, and has a `HEALTHCHECK` on `/api/v1/health`.

Server settings from `apps/server/src/config.ts` can be passed through `.env` (AI provider keys, OAuth clients, GitHub App, search embeddings, Composio, AgentMail, VAPID keys, runner signing key, etc.); all are documented in `.env.example`.

### Backups

- **PostgreSQL:** `docker/pgbackrest.conf.example` contains a complete pgBackRest setup (full/incremental backups, WAL archiving/PITR, and a restore drill). It runs where PostgreSQL runs; install pgBackRest there and copy the file to `/etc/pgbackrest/pgbackrest.conf` owned by `postgres` (mode `640`), adjusting `pg1-path` to the actual `PGDATA` (`/var/lib/postgresql/18/docker` in the Compose image). For a quick logical backup, write it outside the repository checkout:

  ```sh
  install -d -m 700 "$HOME/vanr-backups"
  docker compose exec postgres pg_dump -U vanr -d vanr > "$HOME/vanr-backups/vanr.sql"
  ```
- **`DATA_DIR`:** back up the `vanr_data` volume to a path outside the repository checkout (for example `$HOME/vanr-backups` or `/var/backups/vanr/`):

  ```sh
  docker run --rm -v vanr_vanr_data:/data -v "$HOME/vanr-backups":/backup alpine tar czf /backup/vanr-data.tar.gz -C /data .
  ```

  It contains mail written by the `file` provider, generated VAPID keys and other local files; the database is not inside it.

Never store database dumps, backups, keys or `.env` files inside the repository checkout: `.dockerignore` excludes common backup, database, key and environment patterns from the build context, but keeping them outside the checkout avoids accidental inclusion by local tooling or git.

### Optional sidecars

`docker/docker-compose.extras.yml` provides optional services, each behind a profile and bound to loopback only:

```sh
cp -n docker/.env.extras.example docker/.env    # fill in required secrets
docker compose -f docker/docker-compose.extras.yml --profile whisper up -d --wait
docker compose -f docker/docker-compose.extras.yml --profile connectors up -d --wait
```

Set `WHISPER_URL` (whisper.cpp speech-to-text with `--convert`, default multilingual `small` model) and `GOTENBERG_URL` (Gotenberg document preview) for the server. The `connectors` profile starts Activepieces Community Edition with its own Postgres/Redis; expose it through an HTTPS reverse proxy and add its `/mcp` URL as a connector in Vanr, as described in the comments in the file. Because the extras services publish on `127.0.0.1`, a Vanr server running on the host can reach them at those loopback ports; a Vanr container needs a shared Compose network or override to reach `whisper:8080`/`activepieces`.

## Runner installation

Pair a computer through the server's runner pairing flow or run the installer script the server serves.

### Linux and macOS (`install.sh`)

```sh
curl -fsSL "https://vanr.example.com/api/v1/runners/install.sh" | sh -s -- --name my-runner
```

The script downloads the single-file bundle (`/runner/vanr-runner.mjs`), verifies its SHA-256, installs a launcher under `$VANR_RUNNER_HOME` (default `~/.vanr-runner`), pairs the runner, and installs a systemd user service on Linux or a launchd agent on macOS. Options: `--name NAME`, `--dir FOLDER`, `--no-exec`, `--no-service`, `--no-pair`.

Prerequisites: Node.js 22+ or Bun on the computer. Agent commands run isolated on Linux, so install `bubblewrap` (`bwrap`) and `socat` (`sudo apt install bubblewrap socat` or your distro's packages). On Ubuntu 24.04+ AppArmor restricts unprivileged user namespaces by default; allow `bwrap` with a dedicated AppArmor profile scoped to the `bwrap` binary instead of weakening the host-wide setting. For example, create `/etc/apparmor.d/bwrap` (adjust the path to match `command -v bwrap` if needed) and reload it:

```sh
sudo tee /etc/apparmor.d/bwrap >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

Do not disable `kernel.apparmor_restrict_unprivileged_userns` host-wide: that weakens the OS-wide user-namespace mitigation for every application on the machine. Keep the exception scoped to the `bwrap` binary and review it when `bubblewrap` is updated.

### Windows (`install.ps1`)

```powershell
Invoke-WebRequest -UseBasicParsing -Uri "https://vanr.example.com/api/v1/runners/install.ps1" -OutFile install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Name my-runner
```

The PowerShell installer uses the same bundle URL and SHA-256 check, creates `vanr-runner.cmd`, pairs the runner and registers a per-user logon scheduled task (with a Startup folder fallback). Options: `-Name`, `-Dir`, `-NoExec`, `-NoService`, `-NoPair`.

Prerequisites: Node.js 22+ or Bun. Agent commands on Windows require WSL2, with `bubblewrap` and `socat` installed inside the WSL distribution (for example `sudo apt install bubblewrap socat` in Ubuntu on WSL2).

## License

[GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only).
