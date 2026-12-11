# Software Factory

A self-hosted Node.js application for creating and tracking software jobs,
running an AI agent on a trusted worker, and reviewing the resulting work
before the user pushes it. Jobs belong to the factory, not to GitHub Issues.

**Early development: not production-ready or deployable. Do not expose it to
the internet.** A Linux worker flow has passed with a fake agent; real agent
credentials, fresh Compose image builds, HTTPS and deployment restore remain
unverified.

Picking up this work? Read [docs/HANDOFF.md](docs/HANDOFF.md) first.

## Run it on your machine

```sh
npm install --no-audit --ignore-scripts
npm run local
```

Open http://localhost:3000. Local mode has no sign-in and needs no HTTPS or tunnel: the server listens on this
machine only and treats a request that reaches it directly on `localhost` as yours. A request through a proxy or
tunnel (any `Forwarded`, `Via`, `X-Real-IP` or Cloudflare header, or another Host) is refused. Data and the key for
job variables live in `.factory-data/` (set `FACTORY_DATA_DIR` to move it, `PORT` to change the port).

`npm run local` also starts a worker for this machine. There is no enrol step: it registers itself on first start. Add a
repository in the dashboard (provider, owner, name, branch) and create a job; the worker downloads the repository when
it claims the first job and fetches before each one, so there is no checkout or commit ID to set up.
It runs as many jobs at once as **Jobs at once** in Settings allows.

Agents need their CLI on your PATH and a sign-in. Sign in once, with no environment variable to set:

```sh
npm run local -- login claude   # runs `claude setup-token`, then asks you to paste the token it prints
npm run local -- login codex    # runs `codex login` into the factory's own Codex folder
```

The Claude token is sealed into the factory's database and given only to Claude (it can also be pasted in
Settings › Tokens). Codex's login lands in `.factory-data/worker/home/codex`, apart from your personal login. A token
in the environment (`CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `COPILOT_GITHUB_TOKEN`)
still works and wins. While no agent is signed in, the dashboard runs and jobs wait; the worker starts by itself
within ten seconds of a sign-in.

GitHub and Bitbucket tokens are optional and go in **Settings › Tokens** (stored encrypted, never shown again):
a read token to import issues, and a publish token for private repositories and pull requests. The environment
variables `FACTORY_GITHUB_READ_TOKEN`, `FACTORY_GITHUB_PUBLISH_TOKEN` and `FACTORY_BITBUCKET_PUBLISH_TOKEN` still work
and win. The check after each job only confirms that the agent left changes; the playbook
asks the agent to run the project's tests.

To open it from another device, require sign-in with `npm run local -- --sign-in` (see
[deployment](docs/deployment.md#sign-in-with-the-built-in-worker)). It keeps the built-in worker.

For a server other people can reach, leave local mode off and use sign-in. The app accepts http or https for its own
address; HTTPS is the reverse proxy's job.

## How it works

1. Sign in to the dashboard with an allowlisted GitHub or OIDC identity.
2. Register a repository and create a job, choosing an agent and optionally a
   worker. The control plane stores jobs and ordered events in SQLite.
3. An enrolled POSIX worker polls for eligible jobs. Claims use leases,
   heartbeats and fencing to reject stale worker reports.
4. The worker creates a Git worktree from a configured local checkout, runs the
   selected agent and a configured verifier, and reports the job state.
5. Review the retained worktree and commit and push changes yourself. The
   factory does not push or merge them.

The dashboard receives live job state through server-sent events, with
replay and a polling fallback. It does not currently stream agent logs.
An expired attempt becomes interrupted, not automatically retried; confirm
the previous worker has stopped before retrying.

## Available so far

- **Jobs:** creation, listing, state transitions and history; manual actions
  use version checks. Creation supports a 24-hour idempotency key.
- **Dashboard:** authenticated job and repository views, job creation,
  live state updates, worker enrollment and revocation, and global provider
  and concurrency settings.
- **Authentication:** GitHub OAuth or generic OIDC with identity allowlisting,
  secure sessions and protected browser APIs.
- **Repositories:** registration and read-only GitHub and Bitbucket Cloud
  adapters. Registration records metadata without verifying remote access.
  Storage supports idempotent GitHub issue snapshots; issue import is not yet
  exposed through the dashboard or API.
- **Workers:** a POSIX bootstrap, single-use enrollment, revocable credentials,
  provider capability checks, supervised processes and local worktrees.
  Claude Code, Codex and Copilot CLI runner primitives are implemented; actual
  CLI authentication and behavior still need live verification.
- **Operations:** Compose and Caddy configuration, an optional worker profile,
  and an online SQLite backup command with an integrity check. Public npm is
  the default; an optional BuildKit secret supports a private registry.

## Planned and unverified

- Complete and verify the dashboard, worker execution, real agent CLIs and
  GitHub/Bitbucket integrations end to end.
- Support persistent agent questions and answers, session resumption,
  active-job cancellation, and richer repository and job settings.
- Provide a reviewable VPS handoff, including a bundle or patch where needed.
  Delivery remains user-managed.
- Verify a fresh image build, deployed login, HTTPS, backup restore and
  operational security. Native Windows workers are not supported.

The target is one owner with trusted repositories and a small number of
concurrent jobs. Workers, containers and Git worktrees are **not** sandboxes
for hostile code. Node 24.14.1 marks `node:sqlite` experimental. One host and
its volumes are a single point of failure.

## Development

1. Install Node.js 24.14.1.
2. Install dependencies:

   ```sh
   npm ci --no-audit --ignore-scripts
   ```

3. Run checks or start the development server:

   ```sh
   npm test
   npm run typecheck
   npm run dev
   ```

The dashboard requires authentication configuration; see
[deployment](docs/deployment.md). Registry access is required for a clean
online install; the public-registry image build has not yet been verified.

## Technology and documentation

The control plane uses Next.js, React, TypeScript and SQLite. Workers are
separate Node processes. Compose and Caddy are prepared for deployment.
Supabase, Vercel, Upstash and an external queue are not used. Identity,
source-control and AI providers remain external services where used.

- [Deployment and backup](docs/deployment.md)
- [Worker setup and manual handoff](docs/worker.md)
- [API contracts](docs/api.md)
- [Progress and verification](docs/progress.md)
- [Technology stack](docs/tech-stack.md)
- [Target architecture diagram](docs/architecture.html)
