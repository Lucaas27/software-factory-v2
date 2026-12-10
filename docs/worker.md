# POSIX worker

The worker runs one job at a time on Linux or another supported POSIX system;
native Windows is unsupported. Real provider CLIs and deployment remain
unverified.

**Use trusted repositories and verifiers only.** A worker, container or Git
worktree is not a sandbox: same-UID processes can access worker files,
credentials and the network. Use a dedicated, minimally privileged account,
restrict egress and never expose publishing credentials to the worker.

## 1. Prepare

Install Node.js 24.14.1, Git, the chosen agent CLI and a verifier. Run them
under a dedicated worker account. The worker does not clone or fetch: prepare
a trusted local checkout and a separate workspace directory first.

Create separate, protected directories for the credential, temporary files,
each configured provider HOME and the verifier HOME. The worker does not
create them. Keep the configuration readable by the worker but not writable
by it or agent processes.

## 2. Configure

Create an operator-managed JSON file. Use an HTTPS origin trusted by the
worker, the registered repository ID and a full lowercase base commit present
in the checkout. All filesystem paths must be absolute.

```json
{
  "apiUrl": "https://factory.example.com",
  "credentialFile": "/var/lib/factory-worker/worker.credential",
  "environment": {
    "path": "/usr/local/bin:/usr/bin:/bin",
    "tempDirectory": "/var/lib/factory-worker/tmp"
  },
  "repositories": [{
    "repositoryId": "11111111-1111-4111-8111-111111111111",
    "repositoryPath": "/srv/factory/repositories/project",
    "workspaceRoot": "/srv/factory/workspaces",
    "baseCommit": "0123456789abcdef0123456789abcdef01234567"
  }],
  "runners": {
    "codex": {
      "executable": "/usr/local/bin/codex",
      "args": [],
      "home": "/var/lib/factory-worker/home-codex",
      "timeoutMs": 240000,
      "maxOutputBytes": 10485760
    }
  },
  "verification": {
    "executable": "/usr/local/bin/factory-verify",
    "args": ["--workspace", "{workspace}", "--base", "{baseCommit}"],
    "home": "/var/lib/factory-worker/home-verifier",
    "timeoutMs": 120000,
    "maxOutputBytes": 1048576
  }
}
```

Configure at least one runner, limited to the providers enrolled for this
worker. Keep each runner and verifier HOME separate and initially empty.
Update the checkout and base commit deliberately; job-provided paths are not
trusted.

Supply provider credentials through the matching environment variables:
`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`; `OPENAI_API_KEY` or
`CODEX_API_KEY`; or `COPILOT_GITHUB_TOKEN`. Do not put credentials in the
configuration, command arguments or logs.

The verifier must be a real executable. Its arguments support `{workspace}`,
`{repositoryId}`, `{jobId}`, `{provider}` and `{baseCommit}`. A successful
exit marks the job ready; it does not guarantee a meaningful test.

## 3. Enroll and run locally

After the control plane is available, enroll with a single-use token on stdin:

```sh
umask 077
read -r -s -p "Single-use worker token: " _worker_enrollment_token
printf '\n'
printf '%s\n' "$_worker_enrollment_token" |
  node scripts/worker.mjs enroll --config /etc/factory-worker/config.json
unset _worker_enrollment_token
```

This uses Bash's silent `read`; a secret manager can pipe the token instead.
Never put it in arguments, shell history or an exported environment variable.
The credential is created once with mode `0600`; it cannot overwrite an
existing file. If enrollment is ambiguous, investigate and issue a new token
instead of retrying the old one. To replace a credential, revoke the old
worker, remove the old credential file and enroll a new worker.

Start polling:

```sh
node scripts/worker.mjs run --config /etc/factory-worker/config.json
```

Empty-queue polling backs off from one to 30 seconds by default. `SIGINT` and
`SIGTERM` stop new claims and request process cleanup. The worker logs job IDs
and status, not agent or verifier output; the dashboard shows job state, not
agent logs. Heartbeat or report ambiguity is an error, not a blind retry.

## Docker Compose worker

1. Build the base image:

   ```sh
   docker build --target worker-base -t factory-worker-base:local .
   ```

   It does not include Git, an agent CLI or a verifier. Add them and any
   required CA certificates to a derived image; verify their versions. Set
   `FACTORY_WORKER_IMAGE` to that local image. Compose does not pull it. Use
   `--no-audit --ignore-scripts` for npm installs. For the private registry,
   prompt for and export the token as described in [deployment](deployment.md),
   add `--secret id=factory_npm_token,env=FACTORY_NPM_TOKEN` to the build
   command, and unset the token afterward.
2. Set all eight worker directory paths in `.env` to separate existing
   directories, restricted to the worker user (for example mode `0700`). Do
   not mount the project directory, Docker socket, control-plane database or
   personal home. The container uses UID/GID 1000 and a read-only root
   filesystem; verify Docker's UID mapping and directory access.
3. Place `config.json` in the configured read-only config directory. Adapt
   the example above to use paths under `/worker/credentials`,
   `/worker/repositories` and `/worker/workspaces`; use
   `/worker/homes/<provider>`, `/worker/homes/verify` and `/tmp` for the
   provider HOME, verifier HOME and temporary directory. Put Git on the
   image's process `PATH` and configured environment path. The image must trust
   the control plane's HTTPS certificate.
4. Enroll with the token on stdin, then protect and remove its source:

   ```sh
   cat /secure/path/to/enrollment-token | docker compose --profile worker run --rm --no-deps -T worker enroll --config /worker/config/config.json
   ```

   Do not retry an ambiguous enrollment with the same token.
5. After review and verification on the intended host, start the worker:

   ```sh
   docker compose --profile worker up -d worker
   ```

   This uses the configured HTTPS origin and does not automatically start
   Caddy. Keep credentials out of build arguments and image layers.

## 4. Review and hand off

For job `J` and generation `G`, the retained branch is `jobs/J-G` and the
workspace is `workspaceRoot/J-G`. Changes may be uncommitted. Review and
commit them, then push them yourself; the worker does not push or merge.
Preserve the workspace and shared Git metadata.

An expired attempt becomes interrupted, not automatically retried. Confirm
that the old worker has stopped before retrying. Process supervision cannot
prevent escaped processes or access to same-UID files.
