# Progress

What has been built, grouped by area, and how it was checked. Add a line under the right heading after each slice (and
note any bug or surprise). Schema numbers are the migration that introduced the change (`src/storage/migrations/`).

## Foundations

- SQLite-backed jobs with ordered events and versioned transitions; cursor-paged lists; idempotent creation (24 h key).
- Sign-in with GitHub OAuth or OIDC, allowlisted identities, hashed session tokens (7 days unused, 30 days at most; an ended session goes to sign-in), CSRF-safe origin checks.
- Worker enrolment and credentials (hashed, revocable); claims are leases with generation numbers, heartbeats,
  capacity limits per provider, and a sweep that interrupts expired attempts without retrying them.
- Local mode (`npm run local`): no sign-in on loopback, self-registering built-in worker that clones at claim time,
  `--sign-in` for use behind an HTTPS proxy.
- Online SQLite backup with integrity check (`scripts/backup.mjs`).
- Removed: Compose, Caddy, Docker images, remote workers (config file, enrolment, worker list) and the private npm
  registry. One server runs one built-in worker.
- CI: lint, typecheck, tests, build, smoke test, image builds, secret scan, PR-title check, and a `template` job that installs and checks `templates/app`.

## Running jobs

- Worktree per job on `<type>/<slug>-<id8>`; Conventional Commit branch and PR names; a commit hook strips agent
  attribution and a post-run check enforces it.
- Delivery modes: manual, open PR, auto-merge on GitHub (the server merges once checks on the exact head commit pass, so a job
  holds no place while they run). Quality gates per repository; a failing gate resumes the agent, up to two fixes.
- Agents: Claude Code, Codex, Copilot, each with its own flags, sign-in, model and effort choice, usage and limit
  handling. A run stopped by a limit is queued again after the reset (schema 38).
- Isolation: explicit agent environment, fail-closed HOME and Git-config checks, sealed per-job variables (20 each).
- Agent talk-back files: progress notes, questions with answers and session resume, review notes, proofs, decisions.
- Dependencies between jobs, including waiting for a pull request to merge; held jobs; retries bounded by `maxAttempts`;
  send-back with feedback; fixing merge conflicts on an open PR (schema 31); archiving; jobs finishing by themselves
  when their PR is merged.
- Per-job numbers (#12), token and cost usage, short-lived proof files.

## Goals and planning

- A goal is turned into a plan by a planner job; chat with the planner; edit and approve; issues can feed a goal.
- New-project goals create the GitHub repository on approval (schema 39).
- A different agent, model and effort can plan (schema 42). A goal too large for one plan splits into phases planned one
  after another on the real code (schema 43).
- Reference page: decisions and notes agents write and read; playbooks (built-in, per repository, in-repo).
- The design stage (schema 65): `product new: …` in Slack has the planner design the product first, with a design
  playbook, 5 to 7 mockup screens and at most three questions. The worker checks the pack (plain HTML and CSS, 40 files,
  4 MB) and uploads it file by file; the server keeps it as version N of the goal's design, opened at
  `/design/<goal>/v<N>/` behind sign-in with a sandbox policy. Each reply in the thread brings the next version. One
  approval, for Slack and the dashboard, creates a new product's public repository (lead on, `auto_merge`), commits the
  design to `design/` on the default branch (for a repository the factory has too), makes the phase goals and deletes the stored
  versions; a retry carries on from the saved repository. For a new product, goal 1 is the real app with sample data
  and goal 2 waits for the owner's **Looks right**, and a reply instead sets a fix goal. The lead is given the job's screenshots and compares
  them with `design/shots/`. Not yet run on a real product.

## Dashboard

- Board by stage (Plan, Queued, Run, Check, Review, Done) with side exits; Review Queue with reasons; Repositories,
  Settings (agents, models, limits, tokens, storage), Audit with filters, Source browser, Releases.
- Live updates by SSE for up to four active jobs and the open goal, with polling fallback; markdown rendering; mobile
  layout checked at 390 px.
- Releases: version and notes from merged work, GitHub release and tag; automatic per repository after a finished goal
  or a week (schema 41).

- Lead agent (schema 59): off by default, per repository. It approves plans, reviews and merges finished work, answers
  agents and rescues failed jobs, and asks in "Needs you" before releases, spending, new accounts or secrets, deleting
  data and product changes. Not yet run on a real repository.

## Storage

- Write-ahead mode; trimming of old notes and compaction every six hours; size shown in Settings.
- Migrations are numbered files (`src/storage/migrations`); SQL lives only in `src/storage`, with one helper for `IN`
  lists; every row parsed with Zod.

## Code structure and tooling

- The admin API is split into one handler file per area (`src/server/admin`); goal detail has one shared function.
- Biome lints and formats; rules that need case-by-case fixes are off in `biome.jsonc`.
- Dead code removed: the worker listing, unused delivery constants, the old sidebar styles in `legacy.css` (503 to 22 lines).

## How it was checked

- Vitest: about 520 tests with fake agent CLIs, real local Git and fake GitHub readers; Linux supervision tests.
- Browser checks (headless, 390 px) for the release dialog, storage card, auto-release switch, planner choice and
  phases. Real runs of Claude jobs, planner goals, pull requests and auto-merge on a live server.
- `npm audit` is prohibited by project decision; install with `--no-audit --ignore-scripts`.

## Known gaps

See "Proven and unproven" and "Next steps" in [HANDOFF](HANDOFF.md).

## Notable fixes

- Release dialog froze the page after closing: a parent `key` kept the closed dialog mounted.
- The worker crash-looped when Copilot was installed (it rejected its own login-folder setting); a test now runs the
  real execution with all three agents' environments.
- Auto-merge gave up a second after the last check; it now polls again before stopping.
- Both Codex and Copilot refused to change files without permission flags; they now run with a sandbox and a screening
  model respectively.
- A sign-in's `Referrer-Policy` made browsers send `Origin: null`; fixed.
- The database was assumed to be in WAL mode when it was not; it now is, and backups use the backup API.
- Runs in Docker Compose (image with the agent CLIs, optional Cloudflare Tunnel profile); `FACTORY_HOST` sets the bind address.
- Commit author and committer are set in Settings (name and email), read for each job.
- Dashboard and worker run in separate containers; `scripts/deploy.sh` restarts the worker only when needed, after draining it.
- Settings files such as `tunnel.env` are left out of the image build.
- A split goal spans the Work page with its phases in two columns on wide screens; status badges never wrap.
- Jobs install development dependencies (no `NODE_ENV=production`), so their checks can run.
- A push uses the current GitHub token, is retried, and records git's reason when it fails.
- Deploys keep the Docker build cache (capped at 5 GB), so an update rebuilds only what changed.
- The container image includes a pinned Flutter, so jobs on Flutter projects can run `flutter test` and `dart`.
- A failed agent run shows the agent's own error on the job, not just its exit code.
- Optional `monitor` Compose profile: Dozzle log viewer behind a read-only Docker socket proxy.
- A Claude run that prints more than one result now uses the last; a failed result says its kind on the job.
- Opening a pull request retries a network failure or gateway error, and a lasting failure names its cause.
- The dashboard and worker log what jobs are doing; the tunnel logs only fatal errors by default.
- The Work page shows a split goal as one card with its phases listed in order.
- Goals on the Work page can be folded; waiting phases' planner jobs stay off the board; a planning goal no longer asks for approval.
- A merged pull request's branch is deleted, whether the factory or a person merged it; proof files are kept 7 days.
- A long goal title no longer makes the Work page wider than a phone screen.
- Agents have a browser and must screenshot visible changes; GitHub pull requests show them from a factory-screenshots branch that keeps 7 days.
- Repository secrets: set once on the Repositories page, given to every job there, masked, and never pushed in a commit.
- Connections: a job can read a Supabase project through the factory's gateway, without holding its token; set up
  in Settings, switched on per repository, every call listed on the job (schema 48).
- Connections can be any MCP server at a public https address, all added the same way (name, address, token); each repository ticks the tools
  its jobs may use.
- A connection can be signed in through the browser, where the server offers it.
- Codex and Copilot jobs use connections as Claude jobs do.
- A running or waiting job can be stopped from its page.
- A sent-back job carries on from its earlier attempt on the same pull request.
- A job no longer holds a job place while its pull request checks run; the server merges it (schema 47).
- An agent can ask for the variables it needs; they are added on the job and the same session continues.
- Fixed: agents could reach the log viewer's Docker proxy, which can hand out the factory's files and keys.
- In the container image agents run as their own user and cannot open the factory's database, keys or tokens.
- Each job that runs at once has its own user and folder, wiped after the job; its branch is kept for the Source page.
- A job's Flutter copy is about 200 MB and removed after it; Copilot is unpacked once in the image.
- The image has Python 3, make, jq and ripgrep, so jobs can run checks that call them.
- Optional Slack alerts when a job is ready for review, waiting for an answer, done or failed: off by default, ids and
  status only, kept in a retried outbox (schema 57). See `docs/notifications.md`. Not yet tried against real Slack.
- What an agent cannot check where it runs no longer keeps its work from merging by itself; a real doubt still does.
- A job whose agent runs out of time carries on by itself once, from the saved work, with twice as long.
- A reply to the lead's question about a failed check merges that commit; a job that ran out of time twice is split.
- Slack alerts say when a plan waits for approval, instead of "ready for review" and "done".
- `scripts/deploy.sh` does the whole deploy: backup first, then the update, then checks of the worker, the gateway and
  the agents' isolation, with one pass or fail line at the end. A changed playbook now restarts the worker, which reads it.
- App playbook (`playbook/app.md`, shown on the Playbooks page as "App playbook") and the same rules in short form in
  the template's `AGENTS.md`. The lead sends back a pull request that changes code with no test change in a repository
  whose playbook is set, unless the title starts with `docs:` or `style:`. CI has a `template` job that installs and
  checks `templates/app`.
- Shared secrets: Settings has a group "Shared by every app" (Cloudflare and Expo tokens required; Resend key and the
  App Store Connect key, key ID and issuer ID optional). Stored sealed like other tokens; migration 066 allows the names.
- GitHub Actions secrets and workflow start (`src/scm/github-secrets.ts`): `putActionsSecrets` seals each value with
  libsodium against the repository key and puts it; `dispatchWorkflow` starts a workflow file. The sign-in has asked
  for the `workflow` scope since an earlier change, so nothing new is asked. A token from before that still signs in
  but cannot push workflow files, and approving a new product says to sign in again.
- App template renderer (`src/server/app-template.ts`): `renderTemplate` turns `templates/app` into the files of a new
  repository, filling `{{name}}`, `{{slug}}`, `{{displayName}}`, `{{bundleId}}`, `{{owner}}` in text files, passing binary
  files through unchanged, skipping ignored build output, and dropping `apps/web` and marked web-only lines unless the
  plan's `repository.web` is true (default false).
- Approval creates the app (`src/server/product-approval.ts`): for a new product with the app wiring, approval first
  refuses when the Cloudflare or Expo token is missing or the GitHub token lacks `workflow`, then sets the repository
  playbook, copies the shared secrets, commits the template plus `design/` (design files win duplicate paths) and
  starts `setup-staging.yml` (a failed start is a warning). The result and the Slack message carry the app name and
  both bundle IDs (letters and digits only in each dot-separated part, so one ID is valid on iOS and Android).
  Existing-repository approval is unchanged.
- Release watch (`src/server/release-watch.ts`, `release-round.ts`, migration 067): every minute, each app repository's
  new commits are read with their marker comments (trusted only from `github-actions[bot]`; the parser copy in
  `src/releases/marker.ts` is tied to the template's by a test) and told to Slack once, oldest first. Approval marks
  a new product's repository as an app; saving a shared secret in Settings copies the set ones to every app
  repository. A commit with no marker is reported as "no staging result" after 75 minutes, longer than the staging
  workflow's 60-minute job limit.
- Production state (`src/releases/production-marker.ts`, `src/storage/app-production.ts`, migration 068): the parser
  for the `factory-production` marker (steps setup, release, restore; tied to the template's
  `scripts/production-marker.mjs` by a test that runs the script; trusted only from `github-actions[bot]`), and
  `AppProductionStore` with each app's setup state and every proposed production release (one per goal, tapped once,
  finished from its own marker, with the restore bookmark kept on the row). App repositories
  refuse the automatic release setting (409 from the dashboard API; turning it off stays allowed) and
  `autoReleasing()` leaves them out.
- Production proposals (`src/releases/production-proposal.ts`, run in the same minute round as the release watch, in its
  own try): the watch records the newest announced ok staging commit with its announce time and the last failure
  (`last_ok_sha`, `last_ok_at`, `last_failed_at`; each outcome in a batch gets its own millisecond so order holds). A
  proposal's identity is (repository, commit): a commit with a proposal in any state is never proposed again. What
  triggers one is a goal first seen done after the repository's newest proposal (`app_goals_done`; goals done when
  the repository was first looked at are baseline and trigger nothing). The candidate is the newest ok commit,
  announced after that goal finished, at least 60 minutes ago, with no failure since, and not already live. The
  version, notes and database change come from GitHub's compare (up to 1000 commits) between the last release (or
  the root commit) and the candidate, with the added `apps/api/migrations/*.sql` read at the candidate; no model is
  asked. Subjects are made plain; what could not be read is said ("and more", "More changes were not checked.").
- Production buttons (`src/slack/handle.ts`, `src/server/production-actions.ts`): a proposal is posted once as a `production`
  Slack message (ref `<release id>:setup` or `:release`, so Set up production and Release are separate messages and
  setup finishing posts the Release one without a schema change; later result and restore messages are new phases of
  the same ref). **Release** taps the row (once), dispatches `release.yml` with `sha` and `version` from the stored
  row, and puts the row back to `proposed` if GitHub refuses. **Set up production** records the proposal's own sha
  with `markSetupStarting` and dispatches `setup-production.yml` with it as `marker_sha` (never `redeploy`); the workflow
  checks `marker_sha` out and deploys it.
  **Restore database** takes the bookmark and commit only from the release row (one guarded `UPDATE ... RETURNING`).
  **Not yet** declines. They use the sign-in token that starts staging's setup; a click is obeyed once, only from the
  saved owner, and only while the proposal is still tappable. `dispatchWorkflow` takes validated `inputs`.
- Production watcher (B4): `watchProduction` runs in the minute release round, reads production markers (bot only) and
  tells Slack; a failed post is retried, nothing is announced twice; 75 minutes without a marker fails the step. A
  rolled-back or pre-deploy failure with a restore point offers Restore database as the `<id>:restore` message (set by
  `finish` itself, only when rolled back or nothing was deployed). `finish`
  now records `rolledBack: false` as failed even when the API is live. Untap and cancels clear the proposal's message so
  it is posted again; a stale Set up production tap says production is already set up.
- Final review fixes: one production step in flight per repository (`tap` and `startRestore` refuse while a release or
  restore runs or setup is starting; proposals wait while a release runs), restore offers withdrawn when a newer release
  is tapped and refused after it, a path-based lead stop on `setup-production.yml`, `release.yml`, `restore-database.yml`
  and `apps/*/wrangler.production.jsonc`, setup deploys the proposal's sha, and several message and checklist fixes.
- Setup checklist (B5): `appChecklist` (`src/releases/app-checklist.ts`) gives an app repository seven items, each read from
  GitHub on every call (secret names only, the Expo project ID in `app.config.ts`, the latest `setup-staging.yml` run, the
  staging and production-setup markers) except the newest release row, which the factory's own database holds. An item
  that cannot be read is `failed` in plain words and the rest still show. It is shown by Slack `status <app>` (matched by
  repository name, any case; plain `status` is unchanged), by `GET …/{provider}/{owner}/{name}/checklist` (404 for a
  non-app repository) and by a "Setup" card in each repository's dashboard card. The Actions secret names are one list in
  `src/storage/tokens.ts` (`actionsSecretNames`), shared with product approval.
- Watching production, storage (3b B1, migration 069): the factory-only read tokens `cloudflare_read` and `expo_read`
  (token names only, not shared secrets, so never copied to a repository and not in the checklist's secret list; set in
  Settings under "Watching production"), the marker fields `apiUrl`, `webUrl` and `databaseId` (a bad one is dropped, not
  refused, as in the template) kept by `AppProductionStore.setAddresses` whenever a trusted marker carries them (a
  missing field keeps its last good value), and `ProductionWatchStore` (`src/storage/production-watch.ts`): uptime
  state that survives restarts, the logs cursor, error kinds seen, and usage warnings given.
- Watching production, uptime (3b B2): `checkUptime` (`src/server/production-uptime.ts`) in the minute release round,
  outside the GitHub-token gate. `recordCheck` no longer marks "down" itself; `announceDown` and `announceUp` are called
  after the Slack post, so a refused post is retried and "back" never comes without "down". Migration 068 to 069 is
  tested with real stored token rows.
- Watching production, errors (3b B3): `checkErrors` (`src/server/production-errors.ts`) and the read client
  `cloudflareRead` (`src/releases/cloudflare-read.ts`: accounts, the telemetry query, GraphQL for B4) in the release
  round, outside the GitHub-token gate, every 15 minutes by the stored cursor. New production kinds go to Slack; staging
  kinds are recorded, and a staging kind under 60 minutes old holds back `proposeReleases`. The level and exception
  filter keys are unproven (see the Unproven list).
- Watching production, usage (3b B4): `checkUsage` (`src/server/usage-check.ts`) once per UTC day after 01:00 in the
  release round (the day is a row in `usage_warnings`), reading Cloudflare GraphQL, Resend's `resend-quota` lines
  (`cloudflareRead.quotaLines`) and Expo (`expoRead`, `src/releases/expo-read.ts`). Limits and prices live in
  `src/releases/free-limits.ts`, checked 2026-12-18. One message, no buttons; R2 also warns at 50% because it bills. The
  Expo query, the telemetry events view and several GraphQL fields are unproven (see the Unproven list).
- Watching production, checklist and docs (3b B5): the checklist has ten items. "Production is being watched" (the
  API address is known and the last uptime check of the API, from `ProductionWatchStore.uptime`, passed), "The
  Cloudflare read token works" (calls `account()`) and "The Expo read token works" (calls `usage()`, passes when at least
  one number comes back) are read live, like the others; a missing token is `owner` with a hint naming Settings,
  "Watching production". `watchingChecklist` (`src/server/production-actions.ts`) holds the tokens inside the closures:
  no value is requested or returned. Docs: every new Slack message quoted in `notifications.md`, the owner steps for the
  two tokens in `deployment.md`, the unproven list in `HANDOFF.md` and the template README, the playbook rule that
  `console.error` is for real errors only.
- The approval message tells the owner to create the Expo project and set its ID in `app.config.ts`; `app.config.ts`
  keeps the display name, bundle ID and slug on their own lines (formatter off for those three), so a long name cannot
  fail the repository's format check. Setup starts `staging.yml` as its last step.
- Production docs (B6): the playbook, `docs/deployment.md` (owner steps), `docs/notifications.md` (every production message), `docs/architecture.md` and the unproven list in `docs/HANDOFF.md` and the template README now describe production setup and release as built: the phone ships only after the live check and is never rolled back.
- Template docs: `templates/app/README.md` (placeholders, layout, workflows) and `playbook/app.md`; the release path is
  described in `docs/HANDOFF.md`, `docs/deployment.md` and `docs/notifications.md`.

### Deferred items

- `copyFailed` (a failed copy of shared secrets after a Settings save) is returned and written to the audit log, but the
  dashboard does not show it yet.
- Per-pull-request web previews were removed from the template's CI so no secret reaches pull-request code. They can
  return when secrets can be limited to an environment that pull requests cannot use.
- The apps' third-party GitHub Actions are pinned by version tag; pinning them to commit SHAs is a later hardening pass.
- `test/goals.test.ts` "a question is answered without touching the plan" is a known flaky test; it needs its own fix
  (run it alone before looking for a cause, never loosen it).
- What has not been run for real is listed under "Proven and unproven" in `docs/HANDOFF.md`.
- Watching production, final fix wave: each D1 database is watched against its own 500 MB free limit (`d1_database_size:<database ID>`,
  named by app) beside the account's 5 GB; the Resend count is read from yesterday's window first (7 days only for the monthly
  count when yesterday is empty) and a full answer is logged; the error and usage steps run on their own in-progress flags so uptime
  is never delayed; no Cloudflare read token means nothing is posted daily; `cause()` knows `ExpoReadError`; the Slack chat closes
  its production-watch store; docs drift fixed.
- App Store launch goal: the Slack command `launch <app>` makes a goal with `storeLaunch` for an app from the template (refused
  for other repositories and while another launch goal is open). Its planner gets `storeLaunchRules`; each job carries a
  `launchPart`, and a plan without pages, listing, screenshots and two chained audits is refused, in the worker and on approval.
- App Store launch, after a release: `afterRelease` (`src/server/store-submit.ts`, called from the production watch with its
  own try) offers Submit to Apple, or sends a new store build by itself after an approval. The offer is a pending Slack
  item of kind `store` (SQL in `src/storage/slack.ts`, posted by the chat loop); its listing facts are read from
  `apps/mobile/store.config.json` at the release commit (`src/releases/store-listing.ts`) and kept on the submission
  (migration 071). The `submit_to_apple` and `not_now_apple` buttons and thread replies are in `src/slack/handle.ts`.
- App Store launch, review and docs: `src/server/store-review.ts` follows each submission (an hourly check, a failed start
  retried after 10 minutes, 2 hours without a marker fails it, 6 waits for a build, 14 days in review, up to 10 pages of
  commit comments; migration 072); a rejection reply becomes a goal. The checklist has an eleventh item, "App Review
  contact given", done when the shared secret `app_review_contact` holds all four fields. Docs: the owner steps are in
  `docs/deployment.md`, the messages in `docs/notifications.md`, what is unproven in `docs/HANDOFF.md`.
- App Store launch, final review fixes: a failed check is tried again and given up after 6 in a row, a failed start of a
  send counts as a try and starts failing for a day end the row (migration 073); the reviewer code stops after 10 wrong
  tries in all (template migration `0002_reviewer_code_tries.sql`); a build release blocked by an open submission says so;
  a Submit tap sends only builds after its release's tap; each phone build carries its release's version (`APP_VERSION`).
- App Store launch minors (app template): `store-check` scans object keys for emails; a failed send that never reached
  Apple's review deletes the reviewer code; an open ready-to-send submission is reused only for its own version (other
  items removed); the reviewer code tries are keyed on an HMAC of the code with `BETTER_AUTH_SECRET`.
- App Store launch minors (review follow-up): giving up on checks after a day says "Following Apple's review stopped"
  for a row already sent; a started run clears the failing mark, so the day counts failures in a row; rows without a
  review start count the 14 days from their creation (not from the last check); a second reply to a rejection is told
  the first fix goal is under way (migration 074, `fix_goal_id`); `decline` takes its time, due uses a strict two hours,
  and the store names its columns.
- App Store launch minors (factory): a tap that fails while the settle loop strips an offer's buttons posts the offer
  again; the "cannot be sent yet" notice is posted once per blocking submission (migration 075); the automatic send's
  message is recorded so replies reach the answer; the checklist's App Review contact item also checks the app's
  `APP_REVIEW_CONTACT` secret; a store run in flight counts as a production step (Release and Restore taps wait, no
  store run starts during another step); the tokens card shows "Saved" for the review contact; docs say "6 failed hourly
  checks in a row" and the long line in notifications.md is wrapped.
- App Store launch minors (final fixes): a failed send that kept the reviewer code says so in Slack; an offer Slack
  refuses stays set aside; a lost check of a row Apple has says the follow-up stopped; "more than 2 hours" is strict
  everywhere; a refused tap says "Another production step or App Store check is still running".
- Automatic factory deploy: after a merge to `main` passes CI, a signed request through Cloudflare Access leaves a
  deploy request in the data volume, a systemd path unit on the host runs `scripts/deploy.sh`, and Slack is told how
  it went. `GET /api/v1/info` and Slack `status` say which commit the dashboard and the worker run (migration 076).
- Deploy watcher fix: it enters the deploy folder as root before acting as the dashboard's user, because Docker's
  volumes folder above it is closed to that user.
- Fewer tokens: (1) the two read-only tokens `cloudflare_read` and `expo_read` are gone: production is watched with the
  shared Cloudflare and Expo tokens, and migration 077 removes stored copies; the Cloudflare token now needs Account
  Analytics: Read and Workers Observability: Read. (2) Job alerts are sent by the Slack app to its owner instead of
  through a webhook, so `FACTORY_NOTIFY_SLACK_WEBHOOK_URL` is gone and only the on switch remains. (3) The deploy
  request needs no Cloudflare service token: Access lets that one path through (Bypass) and the signed body is the proof.
- Settings: the four Apple secrets are set apart under "App Store" as optional; the App Store Connect key takes the
  `.p8` file as it is (no base64 step); the App Review contact is four boxes instead of JSON, which also fixes the long
  example that ran off the card on a phone.
- Connections: a failed browser sign-in now writes a one-line reason to the server log (no code, state or address), since the page only says it did not finish.
- Settings: the App Store group is headed "phone apps only" and says web apps never use it; the Expo token says it builds the phone app.
- Every new app now has its web app (`repository.web` defaults to true). Its front page (`/`) shows the app's name and a download button that says "Coming soon on the App Store" until the app is live: the page asks Apple's public lookup for the app by its bundle ID, so the link appears by itself (it asks the UK storefront, `storeCountry` in `store-links.ts`; `storeLinks.appStore` overrides it); the sample feature moved to `/home`.
- Apps page (`/apps`, `GET /api/v1/apps`): every app with its web and backend addresses for staging and production (and whether each answers now, with a Cloudflare link), the setup state, last staging deploy, live and latest release, App Store state, uptime, newest error kinds, bundle IDs and database names. Apps that are approved but not set up yet are listed too. Read only.
- App Store listing is written in UK English (`en-GB`) by default; apps made earlier with the US key still work.
- Web-only products: a plan can set `repository.mobile` to false. The template then renders with no phone app: no `apps/mobile`, no store scripts or workflow, no Expo or App Store lines in the workflows, a short README, and the web app's `/` shows the product itself. Phone lines in the template are marked `phone` and cut by the render. The template's own workflow tests also stopped depending on the slug placeholder, which a rendered repository had already replaced.
- Web-only products, stage 2: approval needs only the Cloudflare token for a plan with `repository.mobile` false and marks the app in the database (migration 078, `phone_app`); the checklist has seven items for it; `launch` is refused for it; the Apps page shows "Web only" and hides the App Store and bundle ID lines.
- A new product's plan names the product (`repository.displayName`, at most 30 characters); approval uses it for the app and the goal instead of the first line of the request, which could be a whole sentence. A reply to a design changes only what it asks for. The "name too long" message now says to reply in the thread, since there is no rename button.
- A new product's repository leaves `design/` (the approved mockups) and `.factory/` (the jobs' notes) out of Biome. Before, Biome failed on the mockups, so the first CI run and every pull request of a new product were red and nothing merged.
- Agents' notes in `.factory/decisions/` are dated by the calendar; they read 1970-01-01 because the worker passed its timer clock. Approval tries starting `setup-staging.yml` again (after 2, 5, 10 and 20 seconds) when GitHub answers 404, which it does for a commit it made seconds earlier.
- When staging released the web app and the API but the phone could not be built (no App Store Connect key yet), the marker lists the steps still to do (`waiting`) and Slack says "Released to staging" with numbered steps and the app's bundle IDs, instead of "Staging failed". It counts as neither a failure nor a production candidate.
- Approving a product with a phone app creates its Expo project with the shared Expo token (as `eas-cli init` would) and writes the project ID, and the Expo account as `owner`, into `apps/mobile/app.config.ts`, with `extra.eas.projectId`. Before, the owner had to run `npx eas-cli init`, and the config had no `owner`, which a robot token's build needs. If Expo refuses, the approval stands and Slack says why.
- Staging also publishes the phone app as a web page (Worker `<slug>-phone-staging`, with the design's mockups at `/design/`); the template's phone app gets `react-native-web` for it. The marker carries `phonePreview`, the factory keeps each app's newest website and phone addresses (migration 079), and the Looks right message links the website, the phone app and the design. Before, it linked only pull requests, so the phone app could not be seen before the phone build.
- The factory shows an app's own bundle ID: the staging "phone build is waiting" message and the Apps page read `const bundleId` from `apps/mobile/app.config.ts` (at the reported commit), and fall back to the ID worked out from the owner and name. Before, an app whose owner registered other IDs with Apple was shown the wrong ones.
- iOS signing is set up by the factory: the template's `setup-signing.yml` runs `scripts/ios-signing.mjs`, which finds the Apple team from the bundle ID's seed ID and runs `eas-cli credentials:configure-build` for staging and production in a terminal, signed in with the App Store Connect key, answering only the four yes/no questions about making or reusing signing files. Saving the last part of the key in Settings starts it in every phone app; approval starts it when the key is already saved. Before, the first build stopped at "Credentials are not set up" until the owner ran `eas credentials` by hand.
- Phone builds send themselves to TestFlight without stopping: the template's `scripts/submit-profile.mjs` looks up the App Store Connect app ID by bundle ID and writes it and the key into the `eas.json` submit profile before `eas build --auto-submit`, and sets `EXPO_APPLE_TEAM_ID`. Before, the first signed staging build stopped at "Set ascAppId in the submit profile".
- The Apps page groups each app under Staging and Production, lists its D1 databases and R2 buckets with links to Cloudflare, links the phone app's browser preview and its Expo project, builds and updates, explains each part in plain words, and lets each app (or all of them) be folded away. An app whose staging works but whose production is not set up shows "Production pending". Before, the page mixed the stages, had no Expo or R2 and explained nothing.
- Claude models show their version again ("Opus 5.5") in Settings and on job forms. With a token sign-in Claude reports only the family as the name and puts the version in the description, so the label is read from there.
- The image runs Claude Code 2.1.355 (was 2.1.341), whose model list has Opus 5.6 and Sonnet 5.6. "Opus" and "Sonnet" mean the newest of each, so jobs set to them move to 5.6.
- Goals from the command line: `scripts/factory.mjs` starts a product goal (new, or for a repository), shows it with its links and replies to the planner, through `/api/v1/client/goals` and a token of its own (`FACTORY_GOAL_TOKEN` in `deploy.env`). Slack and the command share `src/server/start-product.ts`, so the goals are the same. Approving stays in Slack and the dashboard.
- Agents update themselves: `update-agents.yml` raises Claude Code, Codex and Copilot in the `Dockerfile` every night, runs CI on it, and puts it on `main`, which deploys. CI now also starts each agent in the image and reads its model list (`scripts/check-agents.mjs`).
- "Staging failed" in Slack now says why: the factory reads the failed step and its last lines from the run's log on GitHub and links the log. Apps made earlier get it too, since nothing in their workflows changes.
- Agents ask instead of guessing: a job's prompt now says to ask when the task leaves open something people would notice (what a screen shows, a default, what an API answers), with two or three answers to pick from and the one the agent would choose, and to decide everything else itself. Before, it said to ask only when it could not go on.
