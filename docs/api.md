# HTTP API

All paths start with `/api/v1`. The dashboard calls them with a signed-in session; every write also needs the exact
configured `Origin`. Workers use a separate bearer credential (see the end). Responses carry `Cache-Control: no-store`.
Errors look like `{ error: { code, message, requestId, retryable } }`. Code: `src/app/api/v1/**` (thin route files)
and `src/server/admin/` (`api.ts` checks sign-in, method and origin, then hands the action to a handler file:
`jobs`, `goals`, `lead`, `repositories`, `settings`, `reference`, `workers`).

Lists take `limit` (1–100, default 50) and `cursor`; they answer `{ items, nextCursor }` under their own name.

## Repositories

| Call | What it does |
| --- | --- |
| `GET /repositories` | Registered repositories. |
| `PUT /repositories/{provider}/{owner}/{name}` | Register or change one. Accepts `defaultBranch`, `deliveryMode` (`inherit`, `manual`, `open_pr`, `auto_merge`), `checks` (up to 10 shell commands that must pass before Review), `playbook` (up to 20,000 characters; empty removes it), `enabled`, `autoRelease` (GitHub only), `lead` (`{ enabled, agent? }`; 409 `lead_unavailable` unless the repository is on GitHub and merges by itself). Repeating is safe; a different branch for the same repository is a 409. |
| `DELETE /repositories/{provider}/{owner}/{name}` | Take it out (204). 409 `repository_busy` while jobs are unfinished; finished work is archived, drafts are cancelled, nothing is deleted. Adding it again brings it back. |
| `GET/PUT …/{provider}/{owner}/{name}/secrets` | The repository's secret names; PUT `{ name, value, hosts?, inBody? }` sets one (up to 20; 409 `secret_limit`). `hosts` has the factory keep the value and send it only there, `null` gives it to the agent, left out keeps what it was; 409 `protection_unavailable` without sign-in and an agent user, 400 `protection_too_short` with fewer than 8 letters or digits after any prefix. Answers `{ names, protections }`; values are never returned. 409 `secrets_not_configured` without a secret key. |
| `GET …/{provider}/{owner}/{name}/checklist` | An app repository's setup checklist, checked against GitHub on each call: `{ items: [{ item, state, detail? }] }`, eleven items in order. `state` is `done`, `owner` (you have to act), `factory` (the factory is on it or waits) or `failed`; an item GitHub cannot be read for is `failed` and the rest are still shown. Only secret names are read, never values. 404 `not_found` for a repository that did not start from the app template. |
| `GET /api/v1/apps` | Every app that started from the app template, and what the factory knows of each: `{ apps: [...], cloudflare: { account, subdomain, problem } }`. Per app: the GitHub link, short name, bundle IDs (from the app config at the last reported commit, else worked out from the name), database names and the production database ID, setup state, the web and backend addresses of staging and production (`url`, the Worker name, a Cloudflare dashboard link, and `reach`: `answers`, `no_answer` with the status, or `unchecked`), the last staging deploy, the live and latest production release, the App Store state, uptime and the newest error kinds. The factory asks each `*.workers.dev` address (`/health` for a backend, `/` for a web page) at most once in 30 seconds, so the call takes a few seconds. Staging addresses are worked out from the app's name and the account's workers.dev name, which needs the shared Cloudflare token; without it `cloudflare.problem` says so and the apps are still listed. Read only; never cached. |
| `DELETE …/secrets/{secret}` | Remove one; answers with the names left. |
| `GET/PUT …/{provider}/{owner}/{name}/connections` | Which tools of which connections the repository's jobs may use: `[{ id, name, tools, allowed }]`; PUT `{ choices: [{ connectionId, tools }] }` replaces what is ticked. |
| `GET …/github/{owner}/{name}/issues` | Newest 50 open issues, with the `jobId` of any already imported. |
| `POST …/issues/import` | `{ issues: [number], provider, changeType? }` (1–20) makes one held job per issue; already imported ones are skipped. |

Delivery: the repository's mode overrides the global default in Settings, and is fixed when an attempt is claimed.
Disabled repositories are hidden from pickers; their jobs keep running.

## Jobs

| Call | What it does |
| --- | --- |
| `POST /jobs` | Create. Body: `repositoryId, title, description, provider`, optional `workerId`, `model`, `effort`, `changeType` (a Conventional Commits type, default `chore`; names the branch and PR title), `held`, `dependsOn` (≤10 job ids), `environment` (≤20 `{name,value}`). Send a UUID `Idempotency-Key`: the same key and payload returns the first job for 24 hours; a different payload is a 409. |
| `GET /jobs`, `GET /jobs/{id}` | List (`?repositoryId=`, `?archived=true`) or read. Jobs include `held`, `waitsFor`, `conflictingPullRequest`, `parked` (its agent gave its place back and waits for an answer) and `withLead` (the lead agent deals with it) when they apply. The lead agent's own runs are not listed. |
| `PATCH /jobs/{id}/state` | `{ version, state, retryAnyway?, startOver? }`. A retry carries on from the saved work unless `startOver`. Stale version or a disallowed move is a 409, as is any change to a job a worker holds except `stopped`: that ends the attempt, frees its place, and the worker's next heartbeat stops the agent. Moving a failed, stopped or interrupted job to `queued` is a retry; past `maxAttempts` (default 3) it is 409 `retry_limit` unless `retryAnyway`. Nothing retries by itself. |
| `GET /jobs/{id}/handoff` | Latest worker, expected branch and delivery result. |
| `GET /jobs/{id}/events` | Server-sent events for one job. `Last-Event-ID` or `?after=` replays. |
| `GET /jobs/{id}/review` | Why the job is in Review (`reasons`) and earlier send-back notes. |
| `POST /jobs/{id}/rework` | `{ version, feedback, startOver? }` for a `ready` job: back to `queued`, with the feedback in the next prompt. The next attempt starts from the work already saved, unless `startOver` is true. |
| `POST /jobs/{id}/redeliver` | `{ version }` for a `ready` job whose delivery failed: the next attempt sends the saved commits again. No agent runs. |
| `POST /jobs/{id}/approve` | `{ version }` for a `ready` job with an open GitHub pull request, in any delivery mode: it is merged once the checks pass and the job becomes `done`. `GET /jobs/{id}/review` says `mergeable` when this applies. |
| `POST /jobs/{id}/release` | Let a held job be claimed. `DELETE /jobs/{id}` removes a held job that never ran. |
| `PUT /jobs/{id}/agent` | `{ provider, model?, effort? }` (204). Not while running or done. |
| `GET/PUT /jobs/{id}/environment` | Names only are ever returned. PUT replaces; 409 while a worker holds the job; 409 `secrets_not_configured` when the server has no secret key. |
| `PUT /jobs/{id}/dependencies`, `DELETE …/dependencies/{depId}` | Only while `queued` (409 `dependencies_locked`); circles are 409 `dependency_cycle`. |
| `GET /jobs/{id}/notes` | Progress notes from the worker and the agent. |
| `GET/PUT /jobs/{id}/question` | The agent's question, and the answer (409 `no_open_question` unless waiting or `parked`). Answering a parked job queues it again. When `secrets` lists names the agent asked for, PUT also takes `secrets: [{ name, value }]` for those names; they are saved as repository secrets. |
| `GET /jobs/{id}/proofs`, `…/{proofId}` | Evidence files (screenshots, text), kept 7 days. |
| `POST /jobs/{id}/archive` | `{ archived }` for done, failed, stopped or interrupted jobs. `POST /jobs/archive-done` archives every done job. |
| `POST /jobs/{id}/fix-conflicts` | `{ version }` queues the agent to resolve a pull request that conflicts (409 `no_conflict`). |

**Variables.** Every job gets its repository's secrets plus its own `environment`; on the same name the job's value
wins. Both are masked in notes, questions and replies, and a push is refused if a commit holds one of the values (8
characters or more). Images are not checked.

**Dependencies.** A job is not claimed until everything it waits for is `done` and, on GitHub, merged (checked every
30 seconds).

**Merging by itself.** In `auto_merge` mode a job reaches Review as soon as its pull request is open and carries
`mergePending` while the server waits for the checks (up to an hour, looked at every 15 seconds). Sending it back,
stopping or archiving it cancels the merge. A closed-unmerged pull request, a failed or a stopped dependency keeps dependents queued until it is fixed
or the list changes. **Conflicts** on open pull requests are checked every five minutes.

## Goals

A goal is a request a planner agent turns into jobs.

| Call | What it does |
| --- | --- |
| `POST /goals` | `{ repositoryId, title, description, provider, model?, effort?, issues?, planner? }` creates a draft and queues its planner job. `issues` (≤30 open issue numbers) are refined into jobs; `planner` plans with another agent. `newProject: true` instead of `repositoryId` starts a goal with no repository. |
| `GET /goals`, `GET /goals/{id}` | List with `progress` (`planning`, `plan_ready`, `plan_failed`, `running`, `waiting`, `needs_review`, `done`, `cancelled`), or read with `plan`, `messages`, `jobs`, `children` and `parent`. |
| `GET /goals/{id}/stream` | Server-sent `goal` events (same body as the read), up to 8 at once. |
| `GET/POST /goals/{id}/messages` | Goal chat; a person's message queues the planner again. It answers with a new plan, or only with words when nothing in the plan changes. A planner's message names its `agent` (provider, model, effort). |
| `POST /goals/{id}/approve` | `{ plan, held? }` creates the jobs (or, for a plan with phases, one draft goal per phase). The plan may be edited by the person; it is validated (`invalid_plan`). |
| `POST /goals/{id}/cancel` | Cancel; jobs already created stay. |
| `PUT /goals/{id}/agent`, `PUT/DELETE /goals/{id}/planner` | Change the builder or planner agent while a draft is not being planned (204/409). |
| `POST /goals/{id}/start` | Start planning a waiting phase now. |
| `POST /goals/{id}/archive` | Archive a finished or cancelled goal. |
| `POST /goals/{id}/write-plan` | New-project goals: end the discussion and write the plan. |

**Phases.** A planner may answer with 2–8 `phases` instead of `jobs` for work too big for one plan. Approving creates
a draft goal per phase; the first is planned at once, each later one waits until the one before is done (or
`/start`). A new project or a phase cannot be split further.

**New projects.** The plan carries `repository: { name, description, private }`. Approving creates that GitHub
repository with a first commit, then the jobs. A taken name is 409 `repository_not_created`.

**Products.** A product's plan (`brief` and `phases`) is approved by the same code as Slack's **Approve**. For a new
product it creates the repository public whatever `private` says, sets its delivery to `auto_merge`, switches the lead
on, commits the design version of the plan being approved to `design/` on the default branch (`docs: add the approved design`), makes the
phase goals and then deletes every stored version. For a repository the factory has, a design is committed the same
way to `design/` on its default branch. A retry after a failure carries on from the repository already created. 409
`product_not_approved` when the newest plan of a new product has no design ("The design is missing. Reply in this
thread to have it designed again."), when the same product is already being approved ("This is already being
approved."), or when GitHub refused the commit ("GitHub refused the commit to <branch>, so nothing was approved." and
GitHub's reason; nothing else changes), 409 `projects_unavailable` where this server cannot approve products.

**Design pages.** Outside `/api/v1`, for the owner's browser: `GET /design/{goalId}/v{N}/{path}` serves one file of
version N of a goal's design (`index.html`, `name.html`, `name.md`, `name.json`, `shots/name.png`), and
`GET /design/{goalId}/v{N}` sends the browser on to its `index.html` (Next.js drops a trailing slash, and relative
links between pages need the folder in the address). Pages are served with
`Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox`, `nosniff`,
`Cache-Control: private, no-store` and `Referrer-Policy: no-referrer`: nothing in them runs, and they cannot act as the
signed-in owner. `.md` is `text/plain`. Signed out, a page answers 302 to `/` (the sign-in page), not 401. Any other
miss (a bad version, an unknown goal, a path that is not a design file, a design removed after approval, a goal that
is no longer a draft) is the same 404 `not_found`.

## Goals from the command line

For `scripts/factory.mjs`, with `Authorization: Bearer <FACTORY_GOAL_TOKEN>` and no session. The token works only here,
and there is no call to approve, merge or release. 404 until a token of at least 32 characters is set. Code:
`src/server/goal-client.ts`. Setup: [deployment](deployment.md#goals-from-the-command-line).

| Call | What it does |
| --- | --- |
| `POST /client/goals` | `{ product, description }` starts what `product new:` or `product <repository>:` starts in Slack; `product` is `new`, a name or `owner/name`. Answers `{ id, title, links }`; 409 `not_started` with the repositories there are. |
| `GET /client/goals`, `GET /client/goals/{id}` | The goals, or one with its brief, steps, the planner's open question, its goals and jobs with their pull requests, and links (goal, design while it is a draft, staging). |
| `POST /client/goals/{id}/messages` | `{ text }` answers the planner's question, or has the plan written again. Only for a product goal not approved yet (409 `goal_state`); 409 `secret_wanted` when the planner asks for a secret. |

## Lead agent

| Call | What it does |
| --- | --- |
| `GET /lead` | `{ settings: { paused, runsPerDay }, runsLeftToday, items }`. `items` is what waits for the owner: question, recommendation, reason, the `stops` it was raised by and the changed lines that `matches`. |
| `PUT /lead` | `{ paused?, runsPerDay? }`. Pausing stops the lead's runs and cancels merges it started. Answers like the read. |
| `POST /lead/items/{id}/allow` | Let through what a stopped item showed. Only for items with `stops`; 409 `lead_item_settled` otherwise or once settled. |
| `POST /lead/items/{id}/reply` | `{ text }`. An agent's question is answered with it; anything else the lead looks at again, with it as guidance. It never clears a stop. |
| `POST /goals/{id}/hand-over` | Let the lead decide on a plan the owner has written to the planner about (204). |
| `GET /lead/decisions?jobId=` or `?goalId=` | The newest 20 decisions carried out on a job or goal, with their reasons. |

## Reference and releases

- `GET /decisions`, `POST /decisions`, `POST /decisions/{id}/archive`: decisions and notes. Agents read the newest
  (up to 24 KB) on every job; archived entries are left out.
- `GET /playbooks`: the built-in playbooks: the factory's, the design playbook the planner follows when it designs a
  product, the app playbook for jobs in app repositories, and the pinned references for `feat` and `fix` jobs.
- `GET /source/{repositoryId}?branch=&path=`: read-only view of the local worker's clone.
- `GET /audit?limit=&offset=&type=&actor=&repositoryId=`: who changed what (`you`, `lead`, `worker`, `factory`).
- `GET /releases/{repositoryId}`: finished jobs not yet released, history, and the next version and notes (`feat`
  raises the minor version; `fix`, `perf`, `revert` the patch; the first is 1.0.0). `POST` publishes a GitHub release
  and tag `v<version>`; pull requests the factory did not merge are checked with GitHub first. Errors:
  `release_token_missing`, `release_unsupported` (Bitbucket), `nothing_to_release`, `release_failed`, `release_conflict`.
- **Automatic release.** With `autoRelease` on, a repository is checked every ten minutes and released after an
  approved goal finishes, or after a finished job has waited seven days. A failed try waits six hours. Audit entry
  `release.automatic`, actor `factory`.

## Settings

- `GET/PUT /settings`: `{ version, maxConcurrent, enabledProviders, deliveryMode }`. A stale version is 409. An empty
  provider list pauses new claims. A disabled agent is 409 `provider_disabled` when creating work for it.
- `GET/PUT /models`: models each CLI reported, plus saved defaults by provider (`PUT { provider, model, effort }`).
- `GET/PUT/DELETE /git-identity`: the name and email agents commit as, for author and committer (`PUT { name, email }`;
  `DELETE` returns to the worker's default). Read for each job, so a change applies to the next one.
- `GET /limits`: usage windows per provider; a provider with a future `pausedUntil` is not claimed.
- `GET /usage?days=7|30|90`: token and cost totals, with the lead agent's part under `lead`.
- `GET /agents`, `POST/DELETE /agents/{codex|copilot}/sign-in`, `POST …/sign-out`: sign agents in on the machine that
  runs jobs.
- `GET /settings/tokens`, `PUT/DELETE /settings/tokens/{name}`: sealed tokens (`claude_oauth`, `bitbucket_publish`,
  the sign-in ones and the secrets shared by every app: `cloudflare`, `expo`, `resend`, `app_store_connect_key`
  (base64 of the .p8 file, up to 4,096 characters; others up to 1,024), `app_store_connect_key_id`,
  `app_store_connect_issuer`). Values are never returned, only `source` and the last four characters. GitHub tokens cannot
  be pasted: GitHub connects through sign-in.
- `GET /storage`: database size and free space.
- `GET/POST /connections`, `DELETE /connections/{id}`: outside MCP servers jobs may use. `POST
  { name, url, token?, allowChanges? }`; `url` must be a public `https` address with no user name in it, and a Supabase
  one (`https://mcp.supabase.com/mcp`) must end in `?project_ref=…` (400 `invalid_address`; a `read_only` typed there is
  dropped, since the factory decides it). The token is sealed and
  never returned, only its last four characters. Adding reads the server's tool list; `warning` says why when it could
  not. 409 `connections_unavailable` without sign-in or without a user of its own for agents; 409 `connection_exists`; 400
  `invalid_name` for a name an agent already uses, such as `shell` or `write`.
- `POST /connections/{id}/tools` reads the tool list again. `PUT /connections/{id}` `{ allowChanges }` stops the factory
  asking a Supabase server to stay read-only (404 for any other server), and reads the list again. Allowing changes
  unticks the connection in every repository; a tool the server stops offering is unticked too. Going back to reading
  only removes a browser sign-in, which could still write, so the person signs in again.
- Browser sign-in: `POST /connections/{id}/sign-in` answers `{ url, at, server }` (400 `sign_in_refused` with the
  reason; the sign-in, token and registration addresses must be the authorization server's own) and sets a ten-minute cookie; the service sends the browser back to `GET /connections/oauth/callback`, which
  redirects to `/settings?signin=done|failed|unlisted`. Tokens are never returned; a connection shows `auth: "oauth"`
  and `signInNeeded` once the service has ended the sign-in.
- `GET /jobs/{id}/calls`: what the job asked of its connections (time, connection, tool, `ok`/`refused`/`failed`), never
  the arguments or answers. Opening a session or listing tools is logged only when it fails. An attempt is refused after
  500 calls; the factory keeps 5,000 rows in all.

**Storage upkeep.** At start and every six hours the server deletes notes, review notes and questions of archived
jobs finished over 90 days ago and compacts the file when a quarter (and 8 MB) is free. The database is in WAL mode:
copy it with `scripts/backup.mjs`, never by copying the one file.

## Workers

The built-in worker talks to the server over the same API, with a credential it created for itself. There is no
worker list, enrolment or revoke in the dashboard.

Worker side, with `Authorization: Bearer <credential>`: `POST /workers/claim`, `heartbeat`, `report`, `proof`, `design`,
`usage`, `limits`. `design` takes one file of a designing planner's pack, `{ attemptId, generation, path, data }` with
`data` in base64; it answers 400 `invalid_design` for a file the checks refuse, 409 `design_limit` past 40 files or 4 MB
or once the run's pack is finished, and 409 `not_designing` for an attempt that is not designing a product. Claims are
leases with a generation number; a stale report is rejected. Heartbeats and claims return `serverNow` so the worker
needs no synchronised clock. A report that says the agent hit a usage limit ends the attempt as interrupted and pauses
that provider until its reset time. Attempts that miss their lease become `interrupted` (swept every 30 seconds) and are
never retried automatically. `docs/worker.md` covers the worker's behaviour.
