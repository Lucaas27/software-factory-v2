# Self-hosted deployment

**Not production-ready. Do not expose this project to the internet.** Fresh
image builds, real provider CLIs, end-to-end execution, HTTPS and deployment
restore remain unverified. See [progress](progress.md) for the current status.

## Local mode

`FACTORY_LOCAL_MODE=1` (set by `npm run local`) needs only `FACTORY_DATABASE_PATH`. Requests that reach the server
directly on `localhost`, `127.0.0.1` or `[::1]` are signed in as the local user, and writes need an `Origin` that
matches that address. A request is not local when its Host is anything else, it carries `Forwarded`, `Via`,
`X-Real-IP`, a Cloudflare header, an `X-Forwarded-For` with a non-loopback address, an `X-Forwarded-Host` that
differs from Host, or `X-Forwarded-Proto: https`. Do not set it on a server reached through a proxy that rewrites
Host to localhost and strips these headers.

## Sign-in with the built-in worker

`npm run local -- --sign-in` is `npm run local` with sign-in required: the same self-registering worker, cloning and
Settings tokens, and no request is trusted for coming from this machine. It still listens on `127.0.0.1`, so put an
HTTPS proxy on the same host in front of it. For a private address that only your own devices reach, Tailscale works:

```sh
sudo tailscale serve --bg 3000
```

With GitHub sign-in, signing in also asks for the `repo` and `workflow` scopes and keeps that token, sealed, for importing issues,
pushing branches and opening pull requests, so no token needs pasting. It reaches every repository your account can,
and agents run as the same user as the server, so use this only with repositories you trust. A token saved in Settings
or set in the environment is used instead. Removing it in Settings deletes it here; revoke it at GitHub under
Settings › Applications. `workflow` lets a job that edits GitHub Actions workflows be pushed; such a change runs in
CI with that repository's secrets, so read it before you merge, and mind workflows that run on pushed branches.

Set `FACTORY_PUBLIC_ORIGIN` to the address the proxy serves, and one GitHub or OIDC group from `.env.example`, in the
environment (the launcher does not read `.env`). The session secret is created in the data folder unless
`FACTORY_SESSION_SECRET` is set. The OAuth callback is `/auth/callback/github` or `/auth/callback/oidc` on that origin.
Agents run as the same user as the server and can read its data folder, so use trusted repositories only.

## 1. Prepare

Use one Linux host, Docker Compose and trusted repositories. The build uses
public npm by default and needs registry access and any required CA trust.
Dependencies install with `--no-audit --ignore-scripts`; dependencies requiring
install scripts need a reviewed alternative.

## 2. Configure

Copy `.env.example` to `.env`, restrict access (for example `chmod 600 .env`)
and set:

- `FACTORY_PUBLIC_ORIGIN`: the exact public origin, without a trailing slash. Use https: the reverse proxy
  terminates TLS, the app itself accepts http or https.
  Point its public DNS name at the host; Caddy requires ports 80 and 443.
- `FACTORY_SESSION_SECRET`: 32 random bytes encoded as base64url. With Node
  installed, generate it using:

  ```sh
  node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
  ```

  Changing the secret revokes sessions.
- One complete GitHub or OIDC group from `.env.example`. Leave unused variables
  unset, not empty. GitHub requires the numeric account ID. Register the
  callback at `/auth/callback/github` or `/auth/callback/oidc` on the origin.
  Only trust OIDC additional endpoint origins whose operators may receive client
  secrets; restrict outbound access.
- Optionally `FACTORY_GITHUB_READ_TOKEN`: a fine-grained GitHub token with read-only access to Issues. It lets the
  dashboard list a repository's open issues and import them as held jobs. It is only ever used to read. Without it,
  importing is off and everything else works. Keep it apart from the worker's publishing tokens. The same token can
  instead be entered in Settings › Tokens (sealed with `FACTORY_SECRET_KEY`); the variable wins when both are set.
  Publish tokens saved there are used only by the local-mode worker; a worker on another machine keeps reading its
  own environment.

Protect `.env`, the host, Docker access, backups and logs. Shell variables
override `.env`; `docker compose config` without `--quiet` can print secrets.

## 3. Validate and build

```sh
docker compose config --quiet
docker compose build
```

These commands do not verify login, TLS, backups or worker execution. Do not
run `docker compose up` on a shared machine: it publishes ports 80 and 443.
Only after the outstanding readiness and security work is complete, start on
the intended host with `docker compose up -d` and verify TLS, callbacks,
authentication and authorization.

### Optional: private registry

The optional overlay routes the public lockfile through the configured private
registry and verifies the same integrity hashes. Other private registry hosts
are not configured by this overlay. Supply an authorized token as a BuildKit
secret, not in `.env`, build arguments, source, shell history or logs. Tokens
must not contain whitespace or a trailing newline.

In Bash:

```sh
read -r -s -p "Registry token: " FACTORY_NPM_TOKEN
printf '\n'
export FACTORY_NPM_TOKEN
docker compose -f compose.yaml -f compose.registry.yaml build control-plane
unset FACTORY_NPM_TOKEN
```

In PowerShell:

```powershell
$token = Read-Host "Registry token" -AsSecureString
$env:FACTORY_NPM_TOKEN = [System.Net.NetworkCredential]::new("", $token).Password
try {
  docker compose -f compose.yaml -f compose.registry.yaml build control-plane
} finally {
  Remove-Item Env:\FACTORY_NPM_TOKEN
  $token = $null
}
```

Restrict access to the build host and Docker builder. The token is not needed
to run the built image. An authenticated build remains unverified.

## 4. Set up a worker

The worker is optional. Its base image does **not** contain Git, an agent CLI or
a verifier. Follow [worker setup](worker.md#docker-compose-worker) to build an
image, configure mounts and enroll it.

Workers and Git worktrees are not hostile-code sandboxes. Use trusted code and
restrict credentials and network access.

## 5. Back up

SQLite is stored in the `factory-data` volume; existing volumes must be writable
by the `node` user. Use one control-plane instance and do not use a network
filesystem without verifying its safety. Node 24.14.1 marks `node:sqlite`
experimental. Test upgrades and restores before deployment.
The host and volumes remain a single point of failure.

Create `/data/backups` with restricted access in the container, then run:

```sh
docker compose exec -T control-plane node scripts/backup.mjs /data/factory.sqlite /data/backups/factory-unique.sqlite
```

The command requires a new destination and checks its integrity. Securely copy
the backup out of the volume and test restoring it elsewhere. Protect backups,
the session secret, future encryption keys, workspaces, Git metadata and Caddy
state. Do not copy a live SQLite file alone. A failed backup may leave an
incomplete file; inspect and remove that specific file before retrying.
`docker compose down -v` deletes the volumes, including the database.
