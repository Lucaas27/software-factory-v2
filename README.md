# Software Factory

A self-hosted app for turning requests into reviewed code. You describe a goal (or a single job) for a repository; a
planner agent breaks a goal into jobs; a worker runs an AI agent CLI (Claude Code, Codex or Copilot) on each job in its
own Git worktree; you review the result in a dashboard and let it merge. Jobs belong to the factory, not to GitHub
issues, though issues can be imported.

**For one owner and trusted repositories.** Agents run as the same user as the app and are not sandboxed. Do not
expose it to the internet without sign-in and an HTTPS proxy.

Picking up this work? Read [docs/HANDOFF.md](docs/HANDOFF.md) first, then [docs/architecture.md](docs/architecture.md).

## Run it

```sh
npm install --no-audit --ignore-scripts
npm run local
```

Open http://localhost:3000. Local mode needs no sign-in and listens on this machine only; a request through a proxy or
tunnel is refused. Data and the key for sealed values live in `.factory-data/` (`FACTORY_DATA_DIR` moves it, `PORT`
changes the port). `npm run local` also starts a worker for this machine: add a repository in the dashboard and create
a job; the worker clones the repository when it claims the first job. **Jobs at once** in Settings sets how many run
together.

Agents need their CLI on your `PATH` and a sign-in:

```sh
npm run local -- login claude   # runs `claude setup-token`, then paste the token it prints
npm run local -- login codex    # runs `codex login` into the factory's own folder
```

Codex and Copilot can also be signed in from Settings. Without a signed-in agent the dashboard runs and jobs wait.
GitHub access (importing issues, pushing, pull requests, releases) comes from signing in with GitHub. Every other
token (Claude, Codex, Copilot, Bitbucket) is entered in Settings › Tokens; none is read from the environment.

In the Compose setup a secret can also be [kept by the factory](docs/worker.md#secrets-kept-by-the-factory), so that jobs
use it without ever seeing it.

To run it in a container or reach it from another device, use Docker Compose with sign-in and an HTTPS tunnel or proxy
([deployment](docs/deployment.md)).

## Develop

```sh
npm ci --no-audit --ignore-scripts
npm run dev          # dashboard with live reload
npm test             # Vitest
npm run typecheck
npm run lint         # Biome; `npm run format` fixes
npm run build
```

Node 24.14.1. Never run `npm audit` (project decision).

## Documentation

- [Architecture](docs/architecture.md): the parts and what each is for
- [Handoff](docs/HANDOFF.md): rules, where things are, what is verified, what is next
- [HTTP API](docs/api.md)
- [Worker](docs/worker.md): how a job is run
- [Deployment and backup](docs/deployment.md), including the app template and what approving a new product does
- [Slack notifications](docs/notifications.md), including what each merge did on the phone
- [Technology stack](docs/tech-stack.md)
- [Progress log](docs/progress.md)
