# Deployment

Two ways to run it. The first is in use; the second is prepared but its image build, HTTPS and restore are unverified.

## A. Built-in worker, sign-in required (in use)

`npm run local -- --sign-in` runs the app and a self-registering worker in one process, listens on `127.0.0.1` and
requires sign-in. Put an HTTPS reverse proxy on the same host in front of it. For a private address only your own
devices reach, `sudo tailscale serve --bg 3000` works. Run it as a service (a systemd unit under a dedicated user is
what the maintainer uses) and restart it only when no job is running.

Set in the service environment (the launcher does not read `.env`):

- `FACTORY_PUBLIC_ORIGIN`: the exact public origin, no trailing slash.
- One complete GitHub or OIDC group from `.env.example`. GitHub needs the numeric account ID and the callback
  `/auth/callback/github` (OIDC: `/auth/callback/oidc`). Leave unused variables unset, not empty.
- `FACTORY_SESSION_SECRET` (32 bytes, base64url) if you do not want the one created in the data folder. Changing it
  signs everyone out.
- `FACTORY_SECRET_KEY` seals tokens and job variables; created in the data folder if absent. Back it up.

**GitHub access.** Signing in with GitHub asks for the `repo` and `workflow` scopes and keeps that token, sealed, for
issues, branches, pull requests and releases, so no token is pasted. It reaches every repository your account can,
and agents run as the server's user: use trusted repositories only. A token saved in Settings or the environment wins.
`workflow` lets a job that edits GitHub Actions be pushed; such a change runs in CI with that repository's secrets, so
read it before merging. Revoke at GitHub › Settings › Applications.

**Local mode** (`FACTORY_LOCAL_MODE=1`, set by `npm run local`) trusts requests that reach loopback directly. A
request is not local if its Host is anything else or it carries `Forwarded`, `Via`, `X-Real-IP`, a Cloudflare header, a
non-loopback `X-Forwarded-For`, a differing `X-Forwarded-Host` or `X-Forwarded-Proto: https`. Never set it behind a
proxy that rewrites Host to localhost.

## B. Docker Compose with Caddy and separate workers (unverified)

1. One Linux host, Docker Compose, trusted repositories. Dependencies install with `--no-audit --ignore-scripts`.
2. Copy `.env.example` to `.env`, `chmod 600`, and set the same values as above. Shell variables override `.env`, and
   `docker compose config` without `--quiet` can print secrets.
3. `docker compose config --quiet && docker compose build`. Do not `docker compose up` on a shared machine: it
   publishes ports 80 and 443. Verify TLS, callbacks and authorisation on the intended host first.
4. Workers on other machines or in the `worker` profile: see [worker](worker.md). Their base image has no Git, agent
   CLI or verifier.
5. A private npm registry is supported through an overlay and a BuildKit secret (`compose.registry.yaml`,
   `FACTORY_NPM_TOKEN` exported only for the build and then unset). Never put the token in `.env`, build arguments or
   logs.

## Back up

The database is in WAL mode: **never copy `factory.sqlite` alone**. Use SQLite's backup, which also checks integrity and
refuses to overwrite:

```sh
node scripts/backup.mjs /absolute/path/to/factory.sqlite /absolute/path/to/new-backup.sqlite
# Compose: docker compose exec -T control-plane node scripts/backup.mjs /data/factory.sqlite /data/backups/<new>.sqlite
```

Keep `secret.key` with the backup; without it stored tokens and job variables cannot be read. Test a restore on another
machine before you need it. `docker compose down -v` deletes the volumes, database included. Use one control-plane
instance and no network filesystem. The host is a single point of failure.
