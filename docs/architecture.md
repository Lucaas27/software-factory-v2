# Architecture

One Node app: a Next.js dashboard and HTTP API (the **control plane**), a SQLite database, and one or more **workers**
that run AI agent CLIs. Everything runs on a single host that you trust.

```mermaid
flowchart LR
  you[You: dashboard] -->|HTTP + SSE| cp[Control plane<br/>Next.js, API, SQLite]
  cp -->|claim, heartbeat, report| w[Worker]
  w --> agent[Agent CLI<br/>Claude, Codex, Copilot]
  w --> git[(Git worktree)]
  w -->|push, open and merge PR| scm[GitHub / Bitbucket]
  cp -->|read issues, create repos, releases| scm
```

## The parts

| Part | What it is for | Where |
| --- | --- | --- |
| Dashboard | Pages for work (a board of jobs by stage), review, goals, repositories, reference, source, audit, playbooks, settings. Updates live over server-sent events. | `src/app`, `src/components` |
| HTTP API | The only way the dashboard and workers change anything. Checks sign-in, method and origin, then calls a handler per area. | `src/app/api/v1`, `src/server/admin` |
| Storage | One SQLite file (WAL mode) behind one store class per area (jobs, goals, repositories, claims, settings, audit, releases, …). Migrations are numbered files. | `src/storage` |
| Jobs | The unit of work: a task for an agent on a repository, with a state machine (queued → claimed → working → verifying → ready → done, plus waiting, failed, stopped, interrupted), dependencies, attempts and history. | `src/jobs`, `src/storage/jobs.ts` |
| Claims | How a worker takes a job: a lease with a generation number, heartbeats, and rejection of stale reports. Expired leases become `interrupted`, never auto-retried. | `src/storage/claims.ts` |
| Goals and planner | A goal is a request in plain words. A planner agent turns it into a plan of jobs (or phases, for work too big), the person edits and approves it, and the jobs are created. | `src/goals`, `src/storage/goals.ts` |
| Lead agent | Off by default, per repository. Code on the server works out what waits for a decision (finished work, a plan, an agent's question, a failed job), a worker runs an agent that writes one decision file, and code checks it against fixed rules and limits and carries it out. Releases, spending, new accounts or secrets, deleting data and product changes wait for the owner. So does merging work whose checks did not pass: their answer counts for that one commit. A job that ran out of time twice is split, or tried again only if the owner says so. | `src/lead`, `src/server/lead-round.ts`, `src/storage/lead*.ts` |
| Worker | Runs inside the server process. Claims a job, makes a worktree, runs the agent, runs checks, delivers (branch, PR, auto-merge), reports. | `src/workers`, `src/agents`, `src/delivery` |
| Agents | One runner per CLI (Claude Code, Codex, Copilot): flags, sign-in, model lists, usage and limit detection. | `src/agents` |
| Gateway | A service of its own (`scripts/local.mjs --gateway`) that speaks MCP to a job and to the service it was given, so the job never holds the token. The job shows a pass that works only while its attempt runs. Only the tools ticked for the repository. | `src/gateway`, `src/storage/connections.ts` |
| Source control | GitHub and Bitbucket Cloud adapters: read issues, create repositories, open and merge pull requests, publish releases. | `src/scm`, `src/releases` |
| App template and release path | `templates/app` is the starting point of every new product (Expo phone app, optional web app, Cloudflare Worker API, shared package, workflows). On approval the factory renders it, commits it with `design/`, copies the shared secrets into the repository's Actions secrets and starts its staging setup. After each merge the repository's own workflow deploys staging and ships an update or a build, then leaves a marker comment on the commit; the factory reads it and tells Slack. Production works the same way but only on the owner's tap: the factory proposes a release, starts the app's `setup-production.yml`, `release.yml` or `restore-database.yml` when the owner taps, and reads their markers back. It never deploys and never holds a production secret. The first App Store launch follows the same rule: `launch <app>` makes a goal, the factory offers Submit to Apple after a release, and the repository's `store-review.yml` (started by the factory, holding the only Apple key) pushes the listing, asks Apple for a review and later reads its state; the factory reads the `store` markers and tells Slack. | `templates/app`, `src/server/app-template.ts`, `src/server/product-approval.ts`, `src/scm/github-secrets.ts`, `src/server/release-watch.ts` |
| Knowledge | Decisions and notes the agents write and read, and the playbooks that shape every prompt. | `src/knowledge`, `playbook/` |
| Auth | GitHub OAuth or OIDC with an allowlist, hashed session tokens, worker credentials, and local mode (no sign-in on loopback). | `src/auth`, `src/server/auth` |
| Apps page | A read-only view of every app: where its web and backend run in staging and production (staging addresses from the Worker names plus the account's `workers.dev` name), whether each answers (only `*.workers.dev` addresses are asked, at most once in 30 seconds), and what the factory knows of it: setup state, releases, App Store state, uptime, newest error kinds. Each app is a card that folds away, grouped into Staging and Production (web page, backend, phone app with its browser preview and Expo links, D1 database, R2 bucket, bundle ID), under a short explanation of each part. | `src/server/app-overview.ts`, `reach.ts`, `src/components/pages/apps-page.tsx` |
| Watching production | Once an app is in production the factory watches it with checks of its own, reading with the shared Cloudflare and Expo tokens that no agent gets. Every minute it fetches each production address (`/health`; for a web app `/`) and tells Slack after two failures in a row, and when it is back. Every 15 minutes it reads the app's Workers Logs through Cloudflare's telemetry query and tells Slack only about error kinds it has not seen (staging kinds are only recorded, and a fresh one holds a release proposal back). Once a day it reads the account's usage (Cloudflare GraphQL, Resend's quota lines from the logs, Expo) and warns at 70% and 90% (50% for R2, which bills) with what the upgrade costs. It only suggests; it never upgrades or switches anything on. State is in the database, so a restart repeats nothing. | `src/server/production-uptime.ts`, `production-errors.ts`, `usage-check.ts`, `src/releases/cloudflare-read.ts`, `expo-read.ts`, `free-limits.ts`, `src/storage/production-watch.ts` |
| Background upkeep | One in-process loop: expire leases, merge and conflict checks, phase starts, automatic releases, storage trimming, and (every minute) the release watch that tells Slack what each merge to an app repository did on the phone, and the production proposals made once a goal is done and staging has been quiet (`src/server/release-watch.ts`, `release-round.ts`, `src/releases/production-proposal.ts`). | `src/server/claim-maintenance.ts` |

## How a request becomes code

1. You write a goal (or a job). A goal queues a **planner job**; a worker runs the planner and returns a plan.
2. You edit and approve the plan. The jobs appear on the board, ordered by dependencies.
3. A worker claims a ready job, runs the agent in its own worktree and branch, runs the repository's checks, and
   delivers by the repository's mode.
4. The job lands in **Review** with the reasons it needs a person (notes, proofs, unsure points). You approve, send it
   back with feedback, or let it merge. Finished work can be **released** (version and notes from the Conventional
   Commit types), by hand or automatically.

With the **lead agent** on for a repository, it takes your part in steps 2 and 4: it approves plans, reviews each pull
request once its checks have finished, and starts the merge or sends the work back. It is given the pull request's
screenshots and compares them with the approved design's (`design/shots/` on the default branch) where the
repository has one, and sends back a pull request that changes `design/` unasked. It asks you,
in **Needs you** on the dashboard, at the stops above and when a limit is reached.

## Design choices

- **SQLite, one host.** One owner and a handful of concurrent jobs. WAL mode keeps reads fast during writes. The
  dashboard and the worker are separate processes (two containers under Compose) on one host sharing the database file,
  so a dashboard update does not stop a job; backups use SQLite's backup API (`scripts/backup.mjs`).
- **Jobs belong to the factory**, not to GitHub issues. Issues can be imported as held jobs.
- **Files, not logs, between agent and worker.** The agent writes progress, questions, proofs and plans to files whose
  paths are in environment variables; the worker reads them (`docs/worker.md`).
- **Tokens stay behind the gateway.** A connection's token is in the database (sealed) and the gateway's memory, never in
  a job's environment or files. That holds only where agents run as their own user, so elsewhere none can be added. A
  job can still do whatever a ticked tool does: a Supabase connection is read-only until changes are allowed, but
  it can read any row, so connect development projects. Addresses a person typed are reached only over HTTPS and only
  when they resolve to a public address, without following redirects (`src/gateway/remote.ts`).
- **Browser sign-in** follows the MCP authorization specification: PKCE, a single-use state tied to the browser that
  started it, and a resource that must be the server's own address. Tokens are sealed; the gateway and the dashboard
  renew them, one at a time (`src/gateway/oauth.ts`, `src/storage/sign-ins.ts`). Which authorization server is used is the
  server's say, so Settings shows both addresses first and warns when they are different sites.
- **Trust boundary.** In the image agents run as their own user, apart from the factory's database and keys (`docs/worker.md`); without that they are not separated at all. Either way, use trusted repositories.
- **Live updates with SSE** for up to four active jobs and the open goal; a 60-second poll covers the rest.
