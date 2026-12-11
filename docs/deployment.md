# Deployment

One way to run it, anywhere: Docker Compose. The image holds the app, its built-in worker and the agent CLIs (Claude
Code, Codex, Copilot, `git`, `gh`) and builds for amd64 and arm64.

## Compose

```sh
docker compose up -d --build        # local: open http://localhost:3000, no sign-in, this machine only
```

Setting `FACTORY_PUBLIC_ORIGIN` in `.env` turns sign-in on (see below). Two named volumes keep everything:
`factory-data` (database, keys, clones, agent homes) and `factory-home` (CLI caches). The port is published on
`127.0.0.1` only. Update with `git pull && docker compose up -d --build`, and only when no job is running.

**Public access with a Cloudflare Tunnel.** Create a tunnel in Cloudflare Zero Trust, point its public hostname at
`http://factory:3000`, and put `TUNNEL_TOKEN=...` in `tunnel.env` (a separate file, so agents never see it):

```sh
docker compose --profile tunnel up -d --build
```

No port is opened on the host. Put a Cloudflare Access policy on the hostname for a second sign-in layer in front of
the app's own.

## Without Docker

`npm run local -- --sign-in` runs the app and worker in one process, listens on `127.0.0.1` and requires sign-in. Put
an HTTPS reverse proxy on the same host in front of it and run it as a service under a dedicated user. Restart only when
no job is running. The launcher reads the service environment, not `.env`; `FACTORY_HOST` changes the address it
binds (the image sets `0.0.0.0`).

## Settings

In `.env` for Compose, or the service environment otherwise (see `.env.example`):

- `FACTORY_PUBLIC_ORIGIN`: the exact public origin, no trailing slash.
- One complete GitHub or OIDC group. GitHub needs the numeric account ID and the callback `/auth/callback/github`
  (OIDC: `/auth/callback/oidc`). Leave unused variables unset, not empty.

Everything else is created in the data folder: `secret.key` (seals tokens and job variables; **back it up**) and
`session.key` (changing it signs everyone out). Tokens are entered in Settings or come from the GitHub sign-in.

**GitHub access.** Signing in with GitHub asks for the `repo` and `workflow` scopes and keeps that token, sealed, for
issues, branches, pull requests and releases, so no token is pasted. It reaches every repository your account can,
and agents run as the server's user: use trusted repositories only.
`workflow` lets a job that edits GitHub Actions be pushed; such a change runs in CI with that repository's secrets, so
read it before merging. Revoke at GitHub › Settings › Applications.

**Local mode** (`FACTORY_LOCAL_MODE=1`, set by `npm run local`) trusts requests that reach loopback directly. A
request is not local if its Host is anything else or it carries `Forwarded`, `Via`, `X-Real-IP`, a Cloudflare header, a
non-loopback `X-Forwarded-For`, a differing `X-Forwarded-Host` or `X-Forwarded-Proto: https`. Never set it behind a
proxy that rewrites Host to localhost.

## Back up

The database is in WAL mode: **never copy `factory.sqlite` alone**. Use SQLite's backup, which also checks integrity and
refuses to overwrite:

```sh
node scripts/backup.mjs /absolute/path/to/factory.sqlite /absolute/path/to/new-backup.sqlite
```

Keep `secret.key` with the backup; without it stored tokens and job variables cannot be read. Test a restore on another
machine before you need it. Run one instance, and no network filesystem. The host is a single point of failure.
