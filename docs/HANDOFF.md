# Handoff

Start here if you are picking up this repository. It says what v2 is, how to run it, where things live, the
rules the work follows, what is built, what has never been tried for real, and what to do next. Written
2026-12-11, after PR 43. Keep it current when you change something it describes.

## What v2 is

A self-hosted software factory in one Node app. You create jobs (or goals that a planner agent breaks into
jobs) for a repository, a worker runs an AI agent CLI (Claude Code, Codex or Copilot) on each job in its own Git worktree,
and you review the result in a dashboard before it is merged. Jobs live in the factory's SQLite database, not
in GitHub issues. GitHub issues can be imported as held jobs.

The UI and workflow borrow ideas, not code, from diraigent (licence unclear: copy no code or CSS from it) and
from PStack (MIT, feature and bug-fix playbooks adapted, with their notice under `playbook/vendor/pstack/`). The design
plan that the queue below followed is the source of truth for scope:
https://claude.ai/artifact/DjdMbWN5JvBkkEAX1k8rVR

## Run it

```sh
npm install --no-audit --ignore-scripts   # never run npm audit (project decision)
npm run local                             # builds, serves http://localhost:3000, starts a local worker
npm run local -- login claude             # once: runs `claude setup-token`, paste the token it prints
npm run local -- login codex              # optional: Codex login into the factory's own folder
```

- Local mode (`FACTORY_LOCAL_MODE=1`, set by `npm run local`): no sign-in for requests straight to loopback,
  proxied or foreign-Host requests refused. Data in `.factory-data/` (`FACTORY_DATA_DIR`, `PORT` to change).
- `npm run local -- --sign-in` keeps that worker but requires sign-in, for use behind an HTTPS proxy.
- The worker runs as many jobs at once as Settings allows, and the dashboard hides worker enrolment.
- With GitHub sign-in, the sign-in token (`github_account`, `repo` and `workflow` scopes) stands in for both GitHub tokens.
- The worker registers itself (no enrolment) and clones or fetches the repository when it claims a job.
- **Settings › Tokens** takes the Claude OAuth and Bitbucket publish tokens (sealed in `stored_tokens`, never shown
  again). GitHub has none to paste: it connects through sign-in. The env variables
  `CLAUDE_CODE_OAUTH_TOKEN`, `FACTORY_GITHUB_READ_TOKEN`, `FACTORY_GITHUB_PUBLISH_TOKEN`,
  `FACTORY_BITBUCKET_PUBLISH_TOKEN` still work and win.
- `FACTORY_SECRET_KEY` (32 bytes, base64url) seals job variables and tokens; local mode creates one in the data
  folder. `FACTORY_SOURCE_DIR` is where the Source page reads clones (local mode sets it).
- Hosted (not local) mode uses GitHub OAuth or OIDC sign-in and enrolled workers: see `docs/deployment.md` and
  `docs/worker.md`. HTTPS is the reverse proxy's job.
- Back up the data folder's `factory.sqlite` (with `node scripts/backup.mjs <source> <new file>`, absolute paths)
  together with `secret.key`. Without the key, stored tokens and job variables cannot be read.
- Checks: `npm run typecheck`, `npm test` (Vitest), `npm run build`, `node scripts/smoke-local.mjs`. CI
  (`.github/workflows/ci.yml`) runs all four, builds both Docker images, and runs a secret scan and a PR-title
  check.

## Where things are

| Area | Files |
| --- | --- |
| Dashboard pages | `src/app/(app)/{work,review,goals,reference,source,audit,playbooks,repositories,settings}`, `src/components/pages`, shell in `src/components/shell` (Tailwind v4, shadcn-style `src/components/ui`, Catppuccin dark/light) |
| HTTP API | `src/app/api/v1/**`, admin actions in `src/server` (`createAdminApi`), contracts in `docs/api.md` |
| Live updates | SSE only, no WebSocket: `src/server/events/job-stream.ts`, `goal-stream.ts` for goal chat |
| Storage | `src/storage/*.ts` on `node:sqlite`; migrations in `src/storage/database.ts` |
| Claims and leases | `src/storage/claims.ts` (leases, heartbeats, fencing, dependencies, held jobs) |
| Worker | `src/workers/execution.ts` (runs the agent, reads the agent's files, reports), `local.ts`, `isolation.ts`, `scripts/worker.mjs`, `scripts/local.mjs` |
| Agents | `src/agents/runner.ts` (CLI runners, session resume) |
| Delivery | `src/delivery` (push, open PR, auto-merge on GitHub), `src/scm` (GitHub/Bitbucket adapters) |
| Goals and planner | `src/goals/plan.ts`, `src/goals/edit.ts`, `src/storage/goals.ts` |
| Decisions and notes | `src/knowledge/decisions.ts`, `src/storage/decisions.ts`, `.factory/decisions/*.md` in the target repo |
| Releases | `src/releases/{plan,github}.ts`, `src/storage/releases.ts` |
| Playbook | `playbook/default.md`, optional `.factory/playbook.md` in the target repo, per-repo text in Playbooks page |

The agent talks to the worker through files whose paths it gets in env variables: `FACTORY_PROGRESS_FILE`,
`FACTORY_QUESTION_FILE`, `FACTORY_PROOF_DIR`, `FACTORY_REVIEW_FILE`, `FACTORY_PLAN_FILE`,
`FACTORY_DECISIONS_FILE`. `docs/worker.md` describes each.

## Rules

- Commits and PR titles: Conventional Commits, body lines at most 100 characters (commitlint-style check in CI).
- Commits are authored as Lucas Gomes `<60785299+Lucaas27@users.noreply.github.com>` with no Co-Authored-By,
  Claude-Session or "Generated with" lines. The factory itself strips agent attribution from job commits.
- Work on a fresh branch from `origin/main` for every PR, named like its commit: `<type>/<topic>` (for example
  `fix/keep-job-creation-order`), with no tool or agent name in it. Never force-push.
- Merging: Lucas's standing rule is to squash-merge a v2 PR as soon as every check is green on its head commit,
  without asking, then tell him.
- Code the worker loads must be Node type-strip safe: no enums, no constructor parameter properties, no
  namespaces.
- Migrations are idempotent and bump `PRAGMA user_version`. The schema is at **43**. Tests hard-code it:
  `test/repositories.test.ts`, `test/settings.test.ts`, `test/storage-job-idempotency.test.ts` (43) and
  `test/sessions.test.ts` (future version 44). Update all four with a new migration.
- Lease shape changes break `toEqual` checks in `test/delivery.test.ts` and `test/local-worker.test.ts` (the lease
  repository currently carries `knowledge: ""`).
- Secrets only from the environment or the sealed store; never log or return them. Agent output is masked.
- Never skip, disable or loosen a test to get green.
- After resolving a merge with `--ours`, run `node --check scripts/*.mjs` (a bad merge once broke `local.mjs`).

## What is built

Job states are unchanged (10 states); the dashboard groups them into six stages: Plan, Queued, Run, Check,
Review, Done, with failed/stopped/interrupted as side exits.

| PR | What |
| --- | --- |
| 1–10 | CI and secret scan, Conventional Commits, open PR delivery, bounded retries, agent isolation, sealed job variables, playbook and progress notes, agent questions, auto-merge (GitHub) |
| 11 | Job dependencies (schema 15) |
| 12 | GitHub issue import as held jobs, repo dropdown, stage board (16) |
| 13 | Proof evidence (screenshots, text) per job, PStack playbooks (17) |
| 14 | Sign-in fix (Referrer-Policy made browsers send `Origin: null`) |
| 15 | Token and spend numbers where the CLI reports them (18) |
| 16, 17 | Local mode, self-registering worker, clone at claim time |
| 18 | Sidebar shell, repo picker, Dashboard/Work/Repositories/Settings pages |
| 19–21 | `login claude/codex`, sealed tokens in Settings (19), smoke test in CI |
| 22 | Work board and Review Queue |
| 23 | Review reasons, Rework sends a job back with feedback (20) |
| 24 | Repository setup from a link |
| 25 | Quality gates per repository (21) |
| 26 | Audit log and page (22) |
| 27 | Playbooks page, per-repo playbook (23) |
| 28 | Goals and planner jobs (24) |
| 29 | Goal page, plan editor, live planner chat over SSE, assistant drawer (25) |
| 30 | Decisions log, Reference page, knowledge passed to agents (26) |
| 31 | Source page (local mode only) |
| 32 | Releases: version bump and GitHub release from merged jobs (27) |
| 33 | Goal page lists approved jobs, finished goals toggle |
| 35–38 | Images include the styles and playbooks (CI builds them), stable job creation order, branch naming |
| 39 | `npm run local -- --sign-in` |
| 40, 42, 43 | Fixes from the first real runs: failure reasons shown, Claude runs in auto mode, pull requests from worktrees |
| 41 | Model and effort for Claude jobs and goals (28) |
| 45–47 | Dependencies wait for the merge, a way out of a closed pull request (29), archiving (30) |
| 48 | Fix conflicts on an open pull request (31) |

Numbers in brackets are the schema version each PR moved to. `docs/progress.md` has the longer story.

## Tried for real

On a Linux server, with `npm run local -- --sign-in` behind an HTTPS proxy:

- GitHub sign-in.
- Claude Code jobs from claim to Done, with the model list read from the CLI, usage numbers, text proofs and
  review notes.
- A planner goal: the plan was approved and its jobs ran in dependency order.
- Send back (rework) with feedback.
- Pushing to a private repository and opening real pull requests.
- A database backup: it passes the integrity check and the copied key unseals the stored tokens.

## Never tried for real

These have passed tests with fakes, or less:

- Codex and Copilot with a real account: finishing a sign-in, a run on a real model, Copilot's screening model and
  their usage-limit messages. The real programs were run against a stand-in model (commit, progress file, resume).
- Agent questions, resuming a session after an answer, decisions, screenshot proofs, goal chat messages from a
  person.
- `claude setup-token` login on macOS through `npm run local -- login claude`.
- Auto-merge, Bitbucket anything.
- Waiting for a merge, **Start without it**, archiving and **Fix conflicts**: tested with fakes and real local Git only,
  and their buttons have not been looked at in a browser.
- Importing real GitHub issues; publishing a real GitHub release.
- Quality gates running a real project's test command.
- The Compose images behind a proxy, OIDC sign-in, an enrolled remote worker.
- Starting the app from a restored backup.

## Next steps

In order:

1. **Keep agents away from the factory's secrets.** In local mode the agent runs as the same user as the app, so a
   job can read the data folder, including `secret.key`. Use it only on repositories you trust until this is fixed.
2. **Quality gates and auto-merge.** Give a repository a test command, then try auto-merge on a throwaway one.
3. **Issue import and release** against a test repository.
4. **The rest of the untried list**, starting with a restore from backup.
5. Write down every bug and surprise in `docs/progress.md` and update this file.

Open questions for Lucas: diraigent's licence (README said SSPL, `LICENSE.md` said Apache 2.0; until he
confirms, copy nothing from it).
