# Control-plane API

These endpoints are for the single-owner deployment. Browser operations
require an authenticated session; every browser write also requires the exact
configured `Origin`. Responses containing data or credentials use
`Cache-Control: no-store`. The reverse proxy must terminate HTTPS and prevent
direct access to the control-plane port.

- `GET /api/v1/repositories?limit=50&cursor=...` returns
  `{ repositories, nextCursor }`; limits range from 1 to 100.
- `PUT /api/v1/repositories/{provider}/{owner}/{name}` accepts
  `{ "defaultBranch": "main" }` and returns `{ repository }`. Repeating the
  same registration is safe; a different branch for the same identity is a
  conflict. This records metadata only and does not check the remote.
- `GET /api/v1/jobs?limit=50&cursor=...` returns `{ jobs, nextCursor }`.
  `GET /api/v1/jobs/{id}` returns `{ job }`.
- `PATCH /api/v1/jobs/{id}/state` accepts `{ version, state }` for permitted
  manual transitions. A stale version, active attempt or disallowed transition
  returns 409. `GET /api/v1/jobs/{id}/handoff` returns the latest worker and
  expected branch, if any; it does not guarantee that the branch exists.
- `POST /api/v1/jobs` accepts `{ repositoryId, title, description, provider,
  workerId, changeType? }`, where `workerId` may be null and `changeType` is a
  Conventional Commits type (`feat`, `fix`, `perf`, `refactor`, `docs`, `test`,
  `build`, `ci`, `chore`, `style`, `revert`; default `chore`, which never
  causes a release). The type names the job's branch (`<type>/<slug>-<id8>`,
  with `-<n>` from the second attempt) and its pull request title. Supply a UUID `Idempotency-Key`;
  the same key and normalized payload return the original creation snapshot for
  24 hours. Reusing the key with a different payload returns 409. Retrying
  after expiry may create a second job. Repository ID, title and worker ID are
  trimmed; description and provider are compared exactly.
- `PUT /api/v1/repositories/{provider}/{owner}/{name}` also accepts
  `deliveryMode`: `inherit` (follow the global default), `manual` or
  `open_pr` or `auto_merge`. The global default is `deliveryMode` in
  `PUT /api/v1/settings` (`manual`, `open_pr` or `auto_merge`). The effective mode is
  fixed per attempt when it is claimed. `GET /api/v1/jobs/{id}/handoff`
  includes the latest attempt's `delivery` result, if any.
- `PUT /api/v1/repositories/{provider}/{owner}/{name}` also accepts `checks`: up to ten one-line shell commands
  (500 characters each) that must pass before a job reaches Review. Repositories return them as `checks`.
- `GET /api/v1/jobs/{id}/review` returns `{ review: { generation, reasons, feedback } }`: why the job is in Review
  (each reason has `kind`, `tone` attention or info, `title`, `detail`) and earlier send-back notes.
- `POST /api/v1/jobs/{id}/rework` accepts `{ version, feedback }` (1 to 4,000 characters) for a `ready` job and
  moves it back to `queued`. The next attempt's prompt includes the feedback. Same-origin only; 409 if the job is
  not ready or the version is stale. The attempt limit does not apply.
- `PATCH /api/v1/jobs/{id}/state` accepts `{ version, state, retryAnyway? }`.
  Moving a failed, stopped or interrupted job back to `queued` is a retry. Once
  the job has used `maxAttempts` attempts (execution settings, default 3) the
  request returns 409 with code `retry_limit` unless `retryAnyway` is true.
  Nothing retries automatically.
- `GET /api/v1/jobs/{id}/events` streams ordered SSE job events. Supply
  `Last-Event-ID` on reconnect or `?after=` for initial replay. A cursor ahead
  of the current job requires a fresh snapshot. Streams revalidate sessions
  periodically; revocation can take up to five seconds to close a stream.
- `GET /api/v1/workers?limit=50&cursor=...` returns worker status without
  credentials.
- `GET /api/v1/settings` returns `{ settings }`. `PUT /api/v1/settings` accepts
  `{ version, maxConcurrent, enabledProviders }`; a stale version returns 409.
  An empty provider list pauses new claims, not already-running attempts.
  Delivery remains manual.
- `POST /api/v1/workers/enrollments` accepts `{ name, providers }` and returns a
  single-use enrollment token valid for ten minutes. The token is shown only in
  that response; if it is lost, issue a new enrollment rather than retrying.
  `DELETE /api/v1/workers/{id}` revokes the worker credential.

Workers authenticate separately with an `Authorization: Bearer` credential.
`POST /api/v1/workers/enroll` exchanges `{ token }` for a credential once.
`POST /api/v1/workers/claim` accepts `{ requestId, providers? }`; when supplied,
the nonempty provider list must be a subset of the worker's enrolled
capabilities. Repeating the UUID for the same worker returns the same active
lease if its provider remains in the requested list, otherwise it returns
409. `heartbeat` accepts
`{ attemptId, generation }`, and `report` adds `state`. Claims and heartbeats
return `serverNow` so a worker can calculate a conservative lease deadline
without assuming synchronized clocks. A lost enrollment or report response
must not be blindly repeated; reconcile it instead. Expired attempts become
interrupted, never automatically restarted.
After either API runtime initializes, a single-process sweep checks for expired
attempts every 30 seconds; it does not automatically retry them.

Errors use `{ error: { code, message, requestId, retryable } }`. Treat the
retryable flag as guidance for the same logical operation, including its
original idempotency key. Retrying enrollment and state reporting is not safe
without reconciliation. These APIs do not yet constitute a running worker.

## Model and effort

- `POST /api/v1/jobs` and `POST /api/v1/goals` accept optional `model` and `effort` for every agent. Left out, the
  agent uses its default. A goal's choice applies to its planner and its jobs, and a retried job keeps its own.
- `GET /api/v1/models` → `{ models: { claude?, codex?, copilot?: [{ value, label, description, efforts }] } }`, as
  each tool last reported it to the local worker. An agent is missing until then. Copilot's list is every model its
  version knows; which ones an account may use depends on its plan.

- Creating a job or goal, importing issues and changing the agent return 409 `provider_disabled` for an agent that is
  switched off in Settings.

## Job environment variables

- `POST /api/v1/jobs` accepts `environment: [{ name, value }]` (up to 20).
- `GET /api/v1/jobs/{id}/environment` returns `{ names: string[] }`; values are never returned.
- `PUT /api/v1/jobs/{id}/environment` with `{ environment }` replaces them; 409 while a worker holds the job.
- Both return 409 `secrets_not_configured` when `FACTORY_SECRET_KEY` is not set.

## Job dependencies

- `POST /api/v1/jobs` accepts `dependsOn: [jobId, ...]` (up to 10 distinct job IDs). A worker does not claim the job
  until every job it waits for is `done`, and, for a GitHub repository, until the pull request of each one is merged.
  The server asks GitHub about open ones every 30 seconds with the publish token. A pull request closed without
  merging keeps its dependents queued, and their `waitsFor` entry carries `pullRequestClosed: true`. A dependency that fails or is stopped keeps its dependents queued until it
  is retried and finishes, or the dependent's list is changed. An unknown ID returns 404 `dependency_not_found`.
- `GET /api/v1/jobs` and `GET /api/v1/jobs/{id}` add `waitsFor: [{ id, title, state }]` to each job: the
  dependencies that are not done yet or not merged yet; the latter carry
  `unmergedPullRequest`, the pull request number. It is empty when nothing is pending.
- `PUT /api/v1/jobs/{id}/dependencies` with `{ dependsOn }` replaces the list. It is allowed only while the job is
  `queued` (409 `dependencies_locked` otherwise) and refuses a circle, including a job waiting for itself
  (409 `dependency_cycle`).
- `DELETE /api/v1/jobs/{id}/dependencies/{dependencyId}` removes one entry, under the same `queued` rule (204).

## Archiving

- `POST /api/v1/jobs/{id}/archive` with `{ archived }` puts a `done`, `failed`, `stopped` or `interrupted` job away, or
  brings it back (204; 409 `not_archivable` for other states). Retrying an archived job also brings it back.
- `POST /api/v1/jobs/archive-done` with `{ repositoryId? }` archives every done job and answers `{ archived }`, the count.
- `POST /api/v1/goals/{id}/archive` with `{ archived }` does the same for a finished or cancelled goal and its finished jobs.
- `GET /api/v1/jobs` and `GET /api/v1/goals` leave archived items out; `?archived=true` lists only those.

Archiving deletes nothing: releases, dependencies, the audit log and usage totals still include archived work.

## Pull request conflicts

For GitHub repositories the server checks the open pull requests of jobs in Review or Done every five minutes. While
one conflicts with the default branch, `GET /api/v1/jobs` and `GET /api/v1/jobs/{id}` add `conflictingPullRequest`, its
number.

- `POST /api/v1/jobs/{id}/fix-conflicts` with `{ version }` queues the job to have them resolved (204; 409 `no_conflict`
  when there are none). `docs/worker.md` says what the worker does.

## Removing a repository

`DELETE /api/v1/repositories/{provider}/{owner}/{name}` takes a repository out of the factory (204). It answers 409
`repository_busy` while the repository has unfinished jobs. Finished jobs and goals are archived, draft goals are
cancelled and nothing is deleted. Until it is added again, which brings back the same repository, creating or retrying
its work answers 409 `repository_removed`.

## Default models

`GET /api/v1/models` also returns `defaults`, by provider. `PUT /api/v1/models` with `{ provider, model, effort }` saves
one (204); null leaves that part to the agent, and both null removes it. Copilot takes a model only. A claim fills a
job's missing choice from the default; a job that names its own model keeps the agent's own effort.

## Held jobs, repositories and GitHub issue import

- `POST /api/v1/jobs` accepts `held: true`. A held job is queued but no worker claims it. `POST /api/v1/jobs/{id}/release`
  clears the flag (404 if unknown). `GET /api/v1/jobs` and `GET /api/v1/jobs/{id}` return `held`.
- `DELETE /api/v1/jobs/{id}` removes a job that is on hold and has never run (`409 job_not_deletable` otherwise). Jobs
  that waited for it stop waiting and are put on hold.
- `GET /api/v1/jobs?repositoryId={uuid}` lists one repository's jobs only.
- `POST /api/v1/goals` accepts `issues`: up to 30 open GitHub issue numbers for the planner to refine into jobs
  (`404 issue_not_found` for any other). `GET /api/v1/goals/{id}` returns them, with `replaces` naming the held job that
  approving the plan would remove.
- `PUT /api/v1/repositories/{provider}/{owner}/{name}` accepts `enabled` (default true). Disabled repositories are hidden
  from the dashboard picker and the job form; existing jobs keep working.
- `GET /api/v1/repositories/github/{owner}/{name}/issues` returns `{ issues: [{ number, title, url, jobId }], truncated }`:
  the newest 50 open issues (pull requests excluded). `jobId` is set when an issue was imported before.
- `POST .../issues/import` with `{ issues: [number], provider, changeType? }` (1 to 20) creates one held job per issue and
  returns `{ imported: [{ issue, jobId }], skipped }`. An issue already imported is skipped. Errors: 409
  `github_not_configured` (GitHub is not connected and no read token is in the environment), 409 `unsupported_provider` (Bitbucket), 404 `issue_not_found`,
  and 502, 404 or 429 `github_*` when GitHub refuses.

## Tokens

- `GET /api/v1/settings/tokens` → `{ tokens: [{ name, variable, source, hint, updatedAt }] }` for `claude_oauth`,
  `github_account`, `github_read`, `github_publish` and `bitbucket_publish`. `source` is `environment`, `settings`,
  `sign-in` (the GitHub account stands in) or `null`; `hint` is the last four
  characters of a saved token. A value is never returned.
- No GitHub token can be saved this way (400): GitHub connects by signing in. `github_account` can be removed.
- `PUT /api/v1/settings/tokens/{name}` with `{ value }` (8 to 1024 printable characters, no spaces) seals and saves
  it; `DELETE` removes it. Both need a trusted Origin. 409 `secrets_not_configured` without `FACTORY_SECRET_KEY`.
  Stored in `stored_tokens` (schema version 19).

## Progress notes

- `GET /api/v1/jobs/{id}/notes` returns `{ notes: [{ id, generation, source: "worker"|"agent", text, createdAt }] }`, oldest first.
- Workers may add `notes: { worker?: string[], agent?: string[] }` (up to 10 each, 400 characters per line) to `heartbeat` and `report` requests.

## Proof evidence

- The worker gives the agent a directory in `FACTORY_PROOF_DIR`. After the agent finishes, the worker uploads up to 10
  files from it (`.png`, `.jpg`, `.txt`, `.log`, `.md`; links and other files are skipped) with
  `POST /api/v1/workers/proof` `{ attemptId, generation, name, kind: "image"|"text", data: base64 }`. Images must be
  PNG or JPEG up to 1 MB; text must be UTF-8 up to 64 KB, and job variable values in it are hidden. A file with the
  same name in the same attempt replaces the earlier one. Errors: 400 `invalid_proof`, 409 `proof_limit` (10 per
  attempt), 409 `lease_conflict`. At most 30 files are kept per job.
- `GET /api/v1/jobs/{id}/proofs` returns `{ proofs: [{ id, generation, name, kind, type, size, createdAt }] }`, newest
  first. `GET /api/v1/jobs/{id}/proofs/{proofId}` returns the file with `nosniff` and a sandbox policy. Both need a
  signed-in owner. Files are removed after 30 days.

## Usage

- After each agent run the worker sends `POST /api/v1/workers/usage` `{ attemptId, generation, inputTokens,
  outputTokens, cacheReadTokens, cacheWriteTokens, costUsd | null }`. Numbers come from the agent CLI's own output
  (Claude reports tokens and cost, Codex reports tokens only, Copilot reports nothing). At most 50 runs are kept per
  attempt. A failed upload never fails the job.
- `GET /api/v1/usage?days=7|30|90[&repositoryId=]` returns `{ days, total, byDay }`, each with `runs`, the four token
  counts, `costUsd` and `costKnownRuns` (runs that reported a cost). Needs a signed-in owner.
- `GET /api/v1/storage` returns `{ bytes, freeBytes }`: the database file's size and the part of it that deleted rows
  left free. Needs a signed-in owner. The server also trims and compacts the database (see Storage upkeep below).

## Phases (goals too large for one plan)

A planner may return `{ summary, phases: [{ title, description }] }` (2 to 8 phases, no `jobs`) instead of jobs; a plan
has jobs or phases, never both, and a new project or a phase cannot be split. `POST /api/v1/goals/{id}/approve` with
such a plan creates one draft goal per phase (`{ jobIds: [], goalIds, goal }`) and the split goal becomes approved. The
first phase is planned at once. The planner job of each later phase is held, so its goal's progress is `waiting`, until
the phase before it is approved and all its jobs are done (checked every 30 seconds), or until
`POST /api/v1/goals/{id}/start` (`204`; `409` unless it is a waiting phase). A phase's description carries the phase,
the outline and the whole goal, so its planner sees them. `GET /api/v1/goals/{id}` and the goal stream also give
`children` (`id`, `title`, `phase`, `progress`, `jobs`), and a goal shows `parent` (`id`, `title`, `phase`, `of`) when it
is a phase, or `phases` (`total`, `done`) when it was split. Schema 43 adds `parent_goal_id` and `phase` to goals.

## Planner agent

A goal's `provider`, `model` and `effort` are the agent that builds its jobs. By default the same agent plans it.
`POST /api/v1/goals` also accepts `planner: { provider, model?, effort? }` to plan with another one. While a goal is a
draft and its planner is not working, `PUT /api/v1/goals/{id}/planner` (same body as `/agent`) sets it and
`DELETE /api/v1/goals/{id}/planner` puts it back to following the goal's agent. Both give `204`, or `409` once the plan is
settled or the planner is working, or when the agent is switched off in Settings. A goal in the API shows `planner` only
when one was chosen. Changing the goal's own agent leaves a chosen planner alone.

## Automatic releases

`PUT /api/v1/repositories/{provider}/{owner}/{name}` accepts `autoRelease` (boolean, default false, GitHub only). A
repository with it on is looked at every ten minutes. It is released, with the same rules as the Release dialog, when
an approved goal has all its jobs done and one of them is not yet in a release (`after a finished goal`), or when a
finished job no release includes has waited seven days (`after a week`). Pull requests the factory did not merge are
checked with GitHub first. It needs the GitHub publish token; without one nothing happens. A failed attempt (for
example the tag already exists) is not tried again for six hours and is logged as `[release] …`; a success is logged
as `[release]` and recorded in the audit log as done by the factory (`release.automatic`).

## Storage upkeep

At start and every six hours the server drops the progress notes, review notes and questions of archived jobs that
finished more than 90 days ago (the job, its history, delivery and usage stay), and runs `VACUUM` when at least a
quarter of the file, and 8 MB, is free space. Audit rows (5,000), notes per job and proof files (30 days) are capped
elsewhere. A line is logged as `[storage] …` only when something was done.

The database runs in write-ahead (WAL) mode, set when a connection opens it and kept in the file: reads go on while a
write is under way. Next to `factory.sqlite` there are now `-wal` and `-shm` files while it is open. Copy the database
with `scripts/backup.mjs` (it uses SQLite's backup, which includes the log), never by copying the one file alone. The
log is emptied every six hours.

## Usage limits

- `GET /api/v1/limits` → `{ limits: [{ provider, windows: [{ window, used, resetsAt }], pausedUntil, updatedAt }] }`.
  `window` is `five_hour`, `seven_day` or `month`, `used` is a share from 0 to 1 (or null), and times are in
  milliseconds. Jobs of a provider with a future `pausedUntil` are not claimed.
- The worker sends `POST /api/v1/workers/limits` `{ attemptId, generation, limits: { reached, resetsAt, windows } }`.
  With `reached`, the attempt ends as interrupted, the job returns to the queue and the provider is paused until
  `resetsAt`, or for 30 minutes when there is none.

## New project goals

- `POST /api/v1/goals` with `{ newProject: true, title, description, provider, model?, effort? }` starts a goal with no
  repository. Until approval its `repositoryId` is `00000000-0000-4000-8000-000000000000`.
- While `discussing`, the planner only replies; the worker reports `{ state: "ready", reply }`.
  `POST /api/v1/goals/{id}/write-plan` ends the discussion and queues the planner to write the plan.
- The plan then has `repository: { name, description, private }`. Approving creates that repository on GitHub, with a
  first commit, before creating the jobs. Jobs that wait for nothing else wait for the first one. A taken name or a
  GitHub refusal is `409 repository_not_created` and the plan stays open.

## Agent connections

- `GET /api/v1/agents` → `{ agents: [{ provider, canSignIn, installed, ready, method, pending, error }] }`. `method` is
  `token`, `sign-in` or null; `pending` is `{ url, code, expiresAt }` while a sign-in waits.
- `POST /api/v1/agents/{codex|copilot}/sign-in` starts the tool's device sign-in and returns `{ pending }`; `DELETE`
  cancels it. `POST /api/v1/agents/{codex|copilot}/sign-out` removes the login. Only on the machine that runs the jobs.

## Agent questions

- `GET /api/v1/jobs/{id}/question` returns `{ question }` (the latest, with `answer` or null), or null.
- `PUT /api/v1/jobs/{id}/question` with `{ answer }` answers it. 409 `no_open_question` unless the job is waiting and unanswered.
- Workers send `question` with a `waiting` report; the heartbeat response carries `answer` (null until given).
- `GET /api/v1/audit?limit=&before=&repositoryId=` returns `{ entries }`, newest first: job changes (from
  `job_events`, with the actor inferred from the change), deliveries, and dashboard actions recorded in `audit_log`
  (repositories, settings, tokens by name only, releases, answers, job variables by name only, workers). `before` is
  a time in milliseconds for older pages. Each entry has `id`, `at`, `actor` (you, worker or factory), `action`,
  `summary`, `jobId` and `repositoryId`.
- `GET /api/v1/playbooks` returns `{ playbooks }`: the built-in playbooks (`id`, `title`, `appliesTo`, `content`,
  `source`). `PUT /api/v1/repositories/{provider}/{owner}/{name}` also accepts `playbook` (up to 20,000 characters,
  empty removes it); repositories return it as `playbook`.
- `POST /api/v1/goals` accepts `{ repositoryId, title, description, provider }`, creates a draft goal and queues its
  planner job (title "Plan: ..."). `GET /api/v1/goals?repositoryId=` lists goals with `progress` (planning,
  plan_ready, plan_failed, running, needs_review, done, cancelled), the planner job's state and job counts.
  `GET /api/v1/goals/{id}` returns `{ goal, plan, messages }`, where `plan` is the latest plan the planner wrote, or
  null, `messages` is the goal chat (`author` you or planner), and `jobs` lists the jobs an approved plan created, in
  plan order, with `state`, `held` and `dependsOn` (job ids).
- `GET /api/v1/goals/{id}/messages?after=` lists chat messages after an id. `POST /api/v1/goals/{id}/messages` with
  `{ text }` (up to 4,000 characters) adds a message to a draft goal and queues the planner again; it returns
  `{ message, replanning }`. The planner's new plan summary becomes its reply.
- `POST /api/v1/goals/{id}/approve` with `{ plan, held? }` creates one job per planned job (in order, with the
  acceptance criteria in the description, `goal_id` set and the planned dependencies) and marks the goal approved. The
  plan may be the person's edited copy; it is checked like a planner's plan (`invalid_plan`, 400). A goal that is not
  a draft, or whose planner is still working, answers `goal_state` (409). `held: true` holds every new job.
- `POST /api/v1/goals/{id}/cancel` cancels a goal and stops a planner that has not started. Jobs already created stay.
- `GET /api/v1/goals/{id}/stream` is a server-sent event stream for the goal page: a `goal` event with the same body
  as `GET /api/v1/goals/{id}` each time it changes (checked every second), keepalive comments, and an `end` event
  (`lifetime` after 10 minutes, `gone`, `unauthorized`, `too_large`, `unavailable`). At most 8 streams at once.
- `GET /api/v1/decisions?repositoryId=&archived=true` lists Reference entries (`kind` decision or note, `author` agent
  or you, `title`, `context`, `decision`, `consequences`, `jobId`, `archived`), newest first. `POST /api/v1/decisions`
  with `{ repositoryId, kind, title, context?, decision, consequences? }` adds one (a note keeps its text in
  `decision`). `POST /api/v1/decisions/{id}/archive` with `{ archived }` archives or restores one; agents stop reading
  archived entries. Worker reports with `ready` may carry `decisions` (at most 5), stored with the job, values of the
  job's variables hidden. Claims carry `repository.knowledge`: the newest entries as text, at most 24 KB.
- `GET /api/v1/source/{repositoryId}?branch=&path=` is a read-only view of the copy of the repository the local
  worker downloaded (local mode sets `FACTORY_SOURCE_DIR` to the worker's folder). It returns `{ available: false,
  reason }` when there is no such copy, or `{ available: true, branches, branch, path }` with `entries` for a folder or
  `file` (`text`, or `binary` / `tooLarge` over 512 KB) for a file. Branches are the default branch, then job branches,
  then other remote branches. A path outside the repository, or one not on the branch, answers `source_not_found`.
- `GET /api/v1/releases/{repositoryId}` returns `{ candidates, history, next, canPublish }`: finished jobs with a pull
  request not yet released (`merged` true when the factory merged it), earlier releases, and the next version and
  notes (feat raises the minor version; fix, perf and revert the patch version; the first release is 1.0.0).
  `POST /api/v1/releases/{repositoryId}` with `{ major? }` checks each pull request the factory did not merge with
  GitHub, leaves out unmerged ones, creates the GitHub release and tag `v<version>` on the default branch with the
  publish token, and records it (`releases`, `release_jobs`; a job is released once). Errors: `release_token_missing`,
  `release_unsupported` (Bitbucket), `nothing_to_release`, `release_failed` (GitHub refused, for example an existing
  tag), `release_conflict`.

## Audit pages

`GET /api/v1/audit?offset=N` returns `{ entries, total }` for one page (`limit`, default 50), newest first. Optional
`repositoryId` (only that repository's entries), `type` (`job`, `goal`, `delivery`, `repository`, `reference`,
`settings`) and `actor` (`you`, `worker`, `factory`).

## Changing the agent

`PUT /api/v1/jobs/{id}/agent` and `PUT /api/v1/goals/{id}/agent` with `{ provider, model?, effort? }` (204). Model and
effort are optional; left out they are the default. A job must not be running or done; a goal must be a draft
whose planner is not working (409).
