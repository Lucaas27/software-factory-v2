# Implementation progress

## Completed

- Established the new Node project and recorded its architecture and
  development practices.
- Added SQLite-backed factory-owned jobs, ordered events and versioned
  transitions. GitHub issue snapshots are imported idempotently.
- Separated job lifecycle rules and application operations from the SQLite
  adapter. Manual creation rejects issue-import fields.
- Added bounded, cursor-based job listing and tested rollback when writing a
  transition event fails.
- Documented the approved technology stack and migrated the job tests to
  Vitest. Added project-local TypeScript checking.
- Added fail-closed authentication configuration validation and exact identity
  allowlisting for GitHub user IDs and OIDC issuer/subject pairs. These checks
  do not authenticate a user by themselves.
- Added SQLite-backed sessions with random bearer tokens stored as hashes,
  12-hour absolute expiry, individual and global revocation, and allowlist
  revalidation. Database migrations preserve existing job data.
- Added transactional worker claims with provider and worker affinity,
  capacity limits, idempotent claim requests, heartbeats, expiry interruption
  and per-job fencing generations. Active attempts cannot be changed through
  the unfenced job transition operation. After an API initializes, periodic
  maintenance interrupts expired attempts even when no worker is polling;
  it does not retry them.
- Added bounded, read-only GitHub and Bitbucket Cloud repository adapters with
  validated inputs and responses, fixed API hosts and explicit errors.
- Added single-use, ten-minute worker enrollment and revocable worker
  credentials, storing only token hashes and binding each worker to its
  registered provider capabilities. Worker claim, heartbeat and report
  operations can verify credentials and authorization in the same transaction.
- Added local Git worktree creation for trusted repositories without pushing,
  deleting work, or passing source-control credentials. Worktrees share Git
  metadata and are not an isolation boundary.
- Added verified GitHub OAuth and generic OIDC provider operations, including
  state, PKCE, OIDC signature and allowlist checks. Configuration changes
  revoke existing sessions, including after reverting a configuration change.
  Login, logout and secure session cookies are wired to the dashboard.
- Added a responsive Next.js dashboard shell adapted from the previous design.
  Authenticated users can register repositories and create and view jobs.
  The project launch scripts disable Next.js telemetry.
- Added factory-owned repository registration with UUIDs, case-insensitive
  uniqueness and caller-supplied default branches. Repository details are not
  verified remotely, and existing job repository identifiers are not linked
  automatically.
- Added enrollment, claim, heartbeat and report worker HTTP handlers, plus a
  POSIX worker bootstrap. Claims are limited to the worker's configured runners
  and enrolled capabilities. Enrollment and claim retries have different
  semantics.
- Added authenticated job, repository and worker-enrollment APIs, including
  idempotent job creation and replayable, bounded per-job SSE streams. See
  [API contracts](api.md) for retry and event-stream behavior.
- Connected up to four loaded jobs to live event streams, prioritizing active
  jobs. Other loaded jobs refresh periodically, with a visible fallback when
  streams are unavailable.
- Added paginated worker status without exposing credentials. Execution settings
  persist provider availability and concurrency; claims enforce both in the
  same database transaction. The dashboard can enroll and revoke workers and
  edit these settings. Changing settings does not stop active work.
- Added authenticated, version-checked manual job actions and worker handoff
  details. Before retrying an interrupted job, the operator must confirm its
  previous worker has stopped.
- Prepared a Compose and Caddy configuration. The lockfile now uses public npm
  by default; this network resets direct public npm connections, so a fresh
  online image build remains unverified. See [deployment](deployment.md).
  The factory is not yet deployable.
- Added an optional BuildKit secret for an authorized private-registry token.
  Compose configuration and private-registry routing and authentication were
  tested with synthetic values; a real authenticated image build remains
  unverified.
- Verified a clean Windows install offline using cached, integrity-checked
  packages and the public-URL lockfile. Public availability and matching
  integrity of those exact tarballs remain unverified on this network.
- Retried the default Compose build with the public lockfile. It reached
  dependency installation but npm failed with "Exit handler never called";
  direct requests to public npm separately reset on this network.
- Added a non-overwriting SQLite online backup command with an integrity check;
  tests restore a snapshot while the original database remains open and verify
  restrictive backup-file permissions on Linux.
- Phase 1b: held jobs (`jobs.held`, released by the owner), a repository `enabled` flag, a repository filter on the job
  list, GitHub open-issue import (needs `FACTORY_GITHUB_READ_TOKEN`, issues read-only), a repository dropdown kept in
  `?repo=` and local storage, and a six-stage board (Plan, Queued, Run, Check, Review, Done) with failed, stopped and
  interrupted jobs under "Needs attention". The ten job states are unchanged. Tested with a fake GitHub reader; no real
  GitHub issue import or browser check was run.
- Phase 1c: proof evidence. Agents save screenshots and command output in `FACTORY_PROOF_DIR`; the worker uploads
  them (migration 17, `job_proofs`, owner-only, 30-day retention) and the job card shows them under "Proof it works".
  The playbook has a "Prove each change" rule. Image content cannot be masked for secrets. Tested with fake workers
  and agents only; no real agent run or browser check.
- Usage: the worker sends each agent run's token counts and cost (migration 18, `job_usage`); the dashboard shows
  spend, tokens and runs for 7, 30 or 90 days under a "Usage" heading. Cost is only what the agent's CLI reports.
  Tested with fake agents; the real Claude and Codex output shapes are unverified. A resumed Claude session may report
  a running total, so the worker sends only the increase.
- PStack playbooks: pinned, unmodified copies of PStack's bug-fix and feature playbooks live in
  `playbook/vendor/pstack/` with its MIT licence and source commit. `fix` jobs get the bug-fix one and `feat` jobs
  the feature one, after a note that tools they name may not exist here. No per-worker install.

## Verification

- `npm test`: tests cover authentication configuration, sessions, migrations,
  job operations, worker claims and repository read adapters, including
  concurrent claims against the same SQLite database.
- `npm run typecheck`: passes with the project-local TypeScript compiler.
- The production build passed. On a temporary loopback-only server the dashboard
  returned HTTP 200 with a CSP, while settings and worker APIs returned 401
  without a session. Browser automation was blocked by the machine's DevTools
  policy.
- The complete Vitest run passed 167 tests; 17 POSIX-specific tests were
  skipped on Windows. Separate Linux process-supervision tests passed.
- Worker listing, execution settings, claims and admin endpoints passed 18
  targeted tests, and the project typecheck passed after integration.
- Seventeen process-supervision tests passed under Linux in an isolated container
  with networking disabled. Native Windows worker execution remains unsupported.
- An offline Linux integration test exercised a real Git worktree, worker API,
  fake agent process and supervised verification through a ready job. It uses
  `node --experimental-transform-types --test test/worker-linux-e2e.cjs`;
  real provider CLIs and a deployed worker remain unverified.
- npm's advisory audit is prohibited by project decision. Use `--no-audit`
  when installing dependencies. Dependency vulnerabilities have not been
  assessed using that service.

## Remaining work

- Secure and verify every new dashboard and API operation; the existing
  dashboard requires a session and worker endpoints require worker credentials.
- Verify session cleanup, authentication configuration changes and allowlist
  revalidation under deployment conditions.
- Verify real provider CLIs, safe manual handoff and Compose deployment end to
  end. Windows workers are unsupported.
- Complete dashboard integration and verify it in a deployment.
- Confirm production suitability of Node's experimental SQLite API and verify
  the public lockfile and deployment with online image builds.
- Added GitHub Actions CI (`.github/workflows/ci.yml`): typecheck, tests and a
  production build on Node from `.nvmrc`, plus a secret scan
  (`scripts/secret-scan.mjs`) of tracked files and, on pull requests, of the
  lines they add. The scan matches well-known credential shapes only; it is a
  tripwire, not a guarantee. No lint step exists because the project has no
  linter configured.
- Added Conventional Commits naming. Jobs have a `changeType` (default
  `chore`, selectable in the dashboard) that names the job branch
  (`<type>/<slug>-<id8>`) and will name its pull request. Agents get a
  `commit-msg` hook that strips tool attribution and rejects non-conventional
  messages, the worker re-checks commits after the run, and CI checks pull
  request titles. Optional `commitIdentity` sets the agent's commit author.
  Tested with a real `git commit`; not yet run against a real agent CLI.
- Added a configurable delivery policy: off (`manual`, the default) or open a
  pull request (`open_pr`), as a global default in execution settings with a
  per-repository override on the dashboard. The effective policy is stored per
  attempt at claim time. After verification the worker commits loose work,
  pushes the job branch with a token only it holds, and opens a pull request
  on GitHub or Bitbucket Cloud. The result is stored per attempt and shown in
  the job handoff. Tested with fake providers and real local git; not run
  against real GitHub or Bitbucket. Merging is not built yet.
- Bounded retries: execution settings have `maxAttempts` (default 3). After
  that many attempts, a manual retry returns `retry_limit` and the dashboard
  offers "Retry anyway", which resends with an explicit override. Nothing
  retries on its own, so a failing job cannot loop. Spend caps are not built:
  the agent CLIs do not report a cost that can be enforced with a subscription
  login, so the per-run timeout and output limit remain the only bounds.
- Agent isolation hardening. The environment allowlist already kept ambient
  variables away from agents; tests now prove it with hostile variables set in
  the worker process. New fail-closed checks: the worker refuses to start if an
  agent or verifier HOME is the real home or holds known login files, or if a
  repository's Git config holds credentials; the config is rechecked before
  every agent start. Not a sandbox: network and same-user files remain.
- Per-job environment variables. A job can carry up to 20 variables, set when it
  is created or replaced later from the job page (not while a worker holds it).
  Values are sealed with AES-256-GCM using `FACTORY_SECRET_KEY` (bound to the job
  and name), never shown again (the dashboard lists names only), handed only to
  the worker that claims the job, and passed to that agent's process. Names that
  the factory or agent tools use (`PATH`, `GIT_*`, `FACTORY_*`, provider keys)
  are refused. Without the key, variables are refused and such jobs are not
  claimed. Masking of values in stored output arrives with the progress notes.
- Playbook and progress history. `playbook/default.md` is prepended to every agent prompt, with optional
  `.factory/playbook.md` additions from the repository. Agents write plain-language progress lines to a file the
  worker reads; the worker adds its own lines. Notes are stored in `job_notes` (not in job events), masked, capped
  at 300 per job and shown under "What happened" on the job page, refreshing while the job runs.
- Agent questions. An agent writes a question to a file; the job goes to `waiting` and the dashboard shows the
  question with an answer box. The answer is delivered to the worker with a heartbeat and the same agent session is
  resumed with it. Up to three questions per attempt, then the job fails. Stored in `job_questions`.
- Auto-merge (GitHub only). Delivery mode `auto_merge` is now selectable globally and per repository. After
  opening the pull request the worker waits for checks on the head commit and squash-merges only when every check
  passed, at least one reported, the branch is clean and the head is unchanged. Otherwise the pull request stays
  open with a plain reason. Bitbucket stays open-only.
- Job dependencies (phase 1 of the design plan). A job can wait for up to 10 other jobs, chosen when it is created
  or changed later while it is queued. Claims skip a queued job until every job it waits for is `done`, so an
  older blocked job never holds up a free one. Circles and self-references are refused. Stored in
  `job_dependencies` (schema version 15). The dashboard has a "Waits for" picker on the new-job form and shows what
  each job is still waiting for. No new job state: a blocked job stays `queued`. A dependency that fails keeps its
  dependents queued; there is no automatic release.
- Local mode (Lucas's choice, modelled on diraigent's start script). `npm run local` builds once, then serves on
  127.0.0.1 with `FACTORY_LOCAL_MODE=1`: no sign-in for requests that come straight to a loopback address, same-origin
  checks on writes, and no https upgrade. The app now accepts http or https for its own origin and for the worker's
  API URL; TLS is the reverse proxy's concern (identity providers stay https). Checked against a real built server
  with curl (page, API, write with right and wrong Origin, forwarded and foreign Host refused); not yet clicked in a
  browser. The worker still needs the enrolment flow; a self-registering worker is the next slice.
- Local worker (no enrolment, no repository config). The launcher registers the worker straight in the database and
  runs it in process. The worker may now ask `resolveRepository` for a repository that is not in its list; local mode
  answers by cloning or fetching from the provider, using the repository the server sent with the claim. Ran for real:
  built server, a real clone of a public GitHub repository, a fake agent CLI, job reached `ready` and its usage showed
  on the dashboard API. Not run: a real Claude or Codex login, a private repository, opening a pull request.
- No token needed for agents in local mode. `npm run local -- login claude|codex` signs the agent in through the
  browser into the factory's own folder for it; the worker checks `auth status` at start. Agents now always get
  `CLAUDE_CONFIG_DIR` / `CODEX_HOME` inside their isolated HOME. Checked with a fake CLI (login lands in the factory's
  folder, worker reports Claude ready with no token). Not checked with the real Claude or Codex CLI, nor on macOS.
- Tokens in Settings. GitHub read, GitHub publish and Bitbucket publish tokens can be added in Settings › Tokens,
  sealed in `stored_tokens` (schema 19); the environment variable still wins. The issue importer reads the token per
  request and its "no token" message links to Settings. The local worker reads publish tokens per job. With no agent
  ready the local worker now waits instead of failing in a loop, and starts within ten seconds of a sign-in. Node
  engine relaxed to `>=24`. On Lucas's Mac the folder login for Claude failed ("unable to save to keychain"), so
  `login claude` now runs `claude setup-token` and seals the pasted token (`claude_oauth`, given only to Claude).
- Dashboard rebuild (Lucas wants the layout and feel of diraigent, built with Tailwind and shadcn-style components;
  no code copied). UI-1: sidebar with a repository picker and a page per section, dark and light themes (Catppuccin
  colours, MIT). UI-2: the Work page is a six-stage board (or a list) with search and an agent filter; a card opens a
  side panel with the job's controls, progress, proof, variables and handoff. New job and Import issues are dialogs.
  A Review Queue page lists jobs ready for review (approve and mark done, pull request link) and agents waiting for
  an answer; the sidebar shows how many need you, counted from the newest page of jobs. The scroll lock of dialogs
  gets the page's CSP nonce (`x-nonce` request header, `get-nonce`). Checked with Playwright on a local-mode server:
  create a job from the dialog, release a held job, open a job, both themes.
- R1 review reasons. `GET /api/v1/jobs/{id}/review` says why a job is in Review, built from the latest attempt:
  delivery outcome (merged, pull request waiting, checks failed, merge conflict, delivery failed, no changes, manual
  delivery), what the agent wrote to `FACTORY_REVIEW_FILE`, questions asked, missing proof, earlier send-backs.
  `POST /api/v1/jobs/{id}/rework` sends a ready job back to the queue with feedback (a person's choice, so the
  attempt limit does not apply); the next attempt's prompt includes it. Schema 20 adds `job_review_notes`. Review
  Queue cards show the reasons and a Send back form. Tested with fakes only.
- UI-3 repository setup. Repositories page: "Add repository" dialog takes a GitHub or Bitbucket link, an SSH remote
  or owner/name (`src/repositories/parse-source.ts`), a branch and the delivery rule, then selects the new repository.
  Each repository card has an Enabled switch, the delivery rule, a link to the host and "Open its work". The old
  register form and delivery widget are gone. Checked with Playwright on a local-mode server.
- Q1 quality gates. Repositories have `checks` (schema 21), edited on the repository card. The worker runs them after
  the agent and the verifier (`runQualityCheck`, `/bin/sh -c`, verifier HOME, job variables, `CI=1`). A failure resumes
  the agent with the output, at most twice, then the job fails. Output is saved as the proof `checks.txt`. The local
  "agent changed something" check still runs first. Tested with fakes; not yet with a real agent.
- A1 audit. An Audit page (sidebar, like diraigent's) shows one timeline grouped by day, filterable by who acted and
  by the selected repository. Built from `job_events` and `job_deliveries` plus a new `audit_log` (schema 22, newest
  5,000 rows) that the dashboard API writes for repository, settings, token, worker, release, answer, variable and
  dependency changes. Token values and variable values are never written.
- UI-4 Playbooks page. Shows the factory playbook and the vendored PStack playbooks (read-only, read from
  `playbook/` by the server) and an editor for each repository's own instructions (schema 23 `repositories.playbook`,
  up to 20,000 characters). The worker adds them to the agent's playbook after the PStack reference and before the
  repository's `.factory/playbook.md`. Changes are in the audit timeline. The assistant drawer moves to 2b, where it
  becomes the goal chat.
- 2a goals and planner. Schema 24 adds `goals`, `goal_plans` and `jobs.goal_id`. Creating a goal queues a read-only
  planner job; the worker runs it with a planning prompt and `FACTORY_PLAN_FILE`, validates the JSON plan with zod
  (at most 12 jobs, dependencies by position, no loops), retries once, and reports it with `ready`. Goal progress is
  derived from the planner and, later, the goal's jobs. API only; the goal page and approval come in 2b. Tested end
  to end through the real worker API with a fake agent. The plan's gate, one real agent run, is still not done.
- 2b goal page and live chat. Work shows "Active goals" cards with progress bars and a New goal button; an Assistant
  drawer on every page lists goals being planned and starts new ones. The goal page (`/goals/{id}`) shows the plan as
  an ordered list the person can edit (title, what to do, kind of change, done-when checks, move, remove, "waits for"
  chips), Approve plan (optionally holding the jobs) and Cancel goal, next to a chat with the planner. A message queues
  the planner again with the conversation; its new plan's summary is its reply. The page updates live over a
  server-sent event stream (no WebSocket) and falls back to reading every 20 seconds. Schema 25 adds `goal_messages`.
  Checked with Playwright on a local-mode server with a seeded planner; no real agent run yet.
- 3 + K1 Reference page. Schema 26 adds `decisions` (decision or note, from an agent or a person, optional job,
  archived flag). Agents record decisions through `FACTORY_DECISIONS_FILE`; the worker copies them into the job's
  branch as `.factory/decisions/*.md` and reports them with `ready`. Every claim carries the repository's newest
  entries (24 KB) and the worker adds them to the playbook. The Reference page (sidebar) lists decisions and notes per
  repository, adds them and archives them; changes are in the audit timeline. Tested with fakes and checked with
  Playwright on a local-mode server; no real agent run yet.
- S1 Source page. Browse the chosen repository's files and job branches, read only, from the local worker's own
  clone (`src/source/browse.ts`: `for-each-ref`, `ls-tree`, `cat-file` only, hooks and fsmonitor off, no global or
  system Git config). Paths are checked and must exist in the branch's tree. Only in local mode, where the worker shares
  the machine (`FACTORY_SOURCE_DIR`); elsewhere the page says why it is empty. Checked with Playwright.
- V1 releases. A Release button on Work (with a repository chosen) shows the next version and semantic-release style
  notes built from finished jobs with pull requests since the last release, and publishes a GitHub release and tag
  with the publish token. Pull requests the factory did not merge itself are checked with GitHub first. Major versions
  only when the person ticks it. Schema 27 adds `releases` and `release_jobs`. GitHub only; tested with a fake GitHub
  and checked with Playwright. The plan's gate (auto-merge used for real) is not met yet, and no real release was cut.
- 4 polish. An approved goal's page lists its jobs in plan order with where each one is (held, queued, running,
  ready, done...) and what it waits for, each linking to the job; the goal API and stream carry them as `jobs`. Work's
  goal section can show finished and cancelled goals too. The per-repository delivery rule asked for here already
  exists on the repository card (UI-3).
- Image build fix. The images lacked `postcss.config.mjs` (the dashboard was unstyled) and `playbook/` (the worker
  image did not build, the Playbooks page was empty). CI now builds both images and checks for both. Running them
  behind HTTPS is still untried.
- Creation order fix. Jobs made in the same millisecond were ordered by their random IDs in dependency lists, goal job
  lists, worker claims and release candidates. Ties now follow the order the jobs were made in.
- Sign-in with the built-in worker. `npm run local -- --sign-in` requires GitHub or OIDC sign-in and keeps the
  self-registering worker. Covered by the launcher smoke test with dummy settings; a real sign-in is untried.
- Failure reasons. A job that failed during setup (for example a repository that could not be downloaded) showed
  nothing under "What happened". The worker now sends the first line of the error as a progress note.
- Model and effort. A Claude job or goal can name a model and an effort level (schema 28). The local worker asks
  Claude Code which models the sign-in can use (at start and every six hours) and the forms offer that list. A worker
  on another machine does not report a list, so the fields are hidden there.
- First real agent run. Claude could change nothing, because it was started without a permission mode. It now
  runs in auto mode. The job shows the agent's closing message, and says when the agent changed nothing.
- Delivery from worktrees. Opening a pull request always failed with "Git config failed", because the safety check
  read the worktree settings scope, which Git refuses in a linked worktree unless the extension is on.
- First real runs. Claude jobs, a planner goal, send back and pull requests on a private repository all worked after
  the fixes above, and a backup of the database and key was checked. `docs/HANDOFF.md` lists what is still untried.
- Dependencies wait for the merge. A job started as soon as the one before it was approved, so it was written without
  that work while the pull request was still open. It now also waits until GitHub reports the pull request merged.
- Closed pull requests. A job waiting on a pull request that was closed unmerged would wait for ever. The board now says
  so, with a button to start without that work (schema 29).
- Archiving. Done jobs piled up on the board with no way to put them away. Finished jobs and goals can now be archived
  (or every done job at once), viewed with Show archived, and restored (schema 30).
- Conflicts. Nothing noticed or fixed a pull request that conflicted. The factory now marks it, and on request the agent
  merges the default branch into the same branch and resolves it, then hands the job back to Review (schema 31).
- Removing repositories. They could be added or hidden but never removed. A repository with no unfinished jobs can now
  be removed; its history is archived, and adding it again brings it back (schema 32).
- Default models. Settings now holds a model and effort for each agent, used by any job that names none. Codex and
  Copilot receive them as command-line options; neither is installed here, so that is untried (schema 33).
- No workers to set up where the factory runs jobs itself. The built-in worker now runs as many jobs at once as
  "Jobs at once" allows (before, it ran one at a time whatever the number), and Settings no longer shows worker
  enrollment there. Servers that rely on separate workers keep it.
- Default models are always picked from a dropdown. Only Claude reports a list so far, so Codex and Copilot offer
  just the agent's own choice.
- The "agent's own choice" option now reads "Default (model name)". On a job form it names the default saved in
  Settings, which the form did not show before.
- The connection dot sits beside the app name; the phone menu's close button covered it.
- Signing in with GitHub connects the account: the factory keeps that token for issues, branches and pull requests, so
  no GitHub token needs pasting (built-in worker only; schema 34).
- The GitHub sign-in also asks for `workflow`, so jobs that change Actions workflows can be pushed.
- No GitHub tokens to paste: Settings shows only whether the account is connected, and signing in deletes any GitHub
  token saved earlier. Claude and Bitbucket tokens stay.
- The Assistant button sits at the end of each page and no longer floats over its content.
- Audit and Repositories show a page at a time. Audit can be filtered by repository, type and who. Importing issues has
  "Select all".
- Markdown is rendered wherever issues, plans, chats, decisions, playbooks and release notes appear (HTML dropped,
  pictures shown as links). A job that is not running or done, and a draft goal, can be given another agent or model.
- The Assistant button stays at the bottom of the screen again; pages leave room under their last item.
- Agents use the Reference page more: the planner records the choices its plan relies on, build agents are asked to
  record before finishing, the conflict fixer reads the entries, and a job's progress says when they were handed over.
  A newer agent entry replaces an agent's older one with the same title.
- Every job has a short number (#12), given oldest first (schema 35). Cards, lists, search and the goal page
  show it, and a dependency is listed by number alone. Pull requests are written "PR #7" beside them.
- A job still in Plan (on hold, never run) can be deleted, from its card or panel. Jobs that waited for it are put on
  hold. Numbers are never given out twice (schema 36), and a deleted job's issue can be imported again.
- A goal can be given GitHub issues (up to 30). The planner refines them into jobs and says which issues each covers; a
  plan may now hold 30 jobs. Approving links jobs to issues, replaces held jobs made from them, and starts with "Hold"
  ticked. Pull requests say "Closes #5", or "Part of #5" for all but the last job of a split issue (schema 37).
- Settings shows roughly when the Claude token expires (a year after it was saved), and the dashboard warns during its
  last 30 days and after. A token set in the environment has no known date, so nothing is shown for it.
- Recent jobs on the dashboard open the job.
- The dashboard shows each agent's 5-hour, 7-day or monthly usage and when it resets (schema 38). A run stopped by a
  usage limit goes back to the queue, and that agent's jobs wait until the reset, or are retried every 30 minutes when
  no time is given. Claude reports its figures during runs and Codex is asked every 5 minutes. Copilot has no supported
  way to read figures, so it only pauses. Codex and Copilot are tested against fake CLIs only.
- A goal can be for a new project with no repository (schema 39). The person talks it through with the planner, then
  taps "Write the plan". The plan names the repository (private by default) and its jobs, the first of which sets up the
  project. Approving creates the repository on GitHub with the signed-in account, adds it and creates the jobs.
- A message sent while a planner is working is now answered: the planner is queued again.
- Settings has an Agents card (schema 40). Codex and Copilot are signed in there with a link and a code, using each
  tool's own device sign-in, or given an API key or token instead. The worker picks a sign-in up without a restart, and
  a queued job whose agent is not connected says so.
- Jobs run on Codex and Copilot. Without permission flags both refused to change anything, so Codex now runs in its own
  sandbox with only what a commit and the factory's files need, and Copilot with a screening model. Their closing
  message, token counts, model and effort choices and model lists work as Claude's do. The factory's per-job files moved
  into one `<workspace>.factory/` folder. Checked with the real programs against a stand-in model, not a real account.
- Fixed: with Copilot installed, the worker refused its own login-folder setting and restarted over and over, so no
  agent ran any job. A test now passes the worker's environment for all three agents to the real execution.
- Switching an agent off under Enabled providers now hides it everywhere: new job, goal and import forms, change agent,
  the job filter, Settings (Agents, Default models, Tokens) and the usage card. The server refuses it too
  (`provider_disabled`, 409). A job that already has it keeps it in its own form. "Default" for effort now says which
  effort it stands for when the agent tells (Codex does). Model and effort can be chosen for Codex and Copilot; the
  server had only allowed them for Claude.
- A job whose pull request the factory merged is now Done by itself; before, it waited in Review for a click that had
  nothing left to approve. The history says "Done, its pull request was merged" and credits the worker, not you.
- The PStack playbooks no longer name a model, Cursor, subagents or skills (they set a Claude model and used
  Cursor-only commands). They are adapted copies now, and a test fails if a built-in playbook names a model, an editor
  or an agent-specific tool.
- `FACTORY_AGENT_WRITABLE_DIRS` opens extra folders to Codex and Copilot jobs, for tools that write outside the
  workspace (a Flutter SDK's cache failed in Codex's read-only sandbox).
- Fixed auto-merge giving up a second after the last check finished: GitHub still read the branch as "unstable". It now
  looks again a few times (up to six polls) before it stops and leaves the pull request for review.
- Fixed the Release dialog freezing the page. Closing it left it on screen with the page behind it locked (Radix's
  `pointer-events: none` on the body stayed), so only a refresh helped. The dialog was keyed by repository, and that
  key kept the closed dialog mounted. It is no longer keyed; it clears its loaded releases each time it opens instead.
- The database no longer only grows: every six hours the server drops the notes, review notes and questions of jobs
  archived more than 90 days ago (the jobs and their history stay) and compacts the file when a quarter of it is free
  space. Settings shows the database's size under Storage.
- The database now runs in write-ahead mode: a write no longer makes reads wait. Copy it with `scripts/backup.mjs`
  (the nightly backup does), not by copying the one file, because recent writes sit in the `-wal` file until folded in.
- Repositories can release by themselves (Repositories, "Release automatically", off by default, GitHub only): after
  an approved goal has all its jobs done, and when finished work has waited a week. The version, notes and checking
  of unmerged pull requests are the Release dialog's, now one shared function. Schema 41 adds the setting.
- A goal can be planned by a different agent, model and effort from the one that builds its jobs: "Plan with a
  different agent or model" in New goal, and "Change the planner" on a draft goal (with "Same as the jobs" to undo).
  Left alone, the same agent plans it as before. Schema 42 adds the planner columns to goals.
- A goal too large for one plan can be split. The planner may return phases instead of jobs; approving the split makes
  one goal per phase. The first is planned at once, each later one when the phase before it is finished (or with
  "Start planning now"), so its plan is made on the real code. A phase is told to plan jobs and cannot be split again.
  Schema 43.
