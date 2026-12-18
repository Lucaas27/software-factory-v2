# Production Setup and Release Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An app made from the template gets production only when the owner taps **Set up production**. A commit reaches production only when the owner taps **Release**. A release that fails its live checks puts the previous version back by itself, and the owner hears every result in Slack.

**Architecture:** The template gains three workflows that hold the production credentials: `setup-production.yml`, `release.yml` and `restore-database.yml`. Each one ends by leaving a `factory-production` marker comment on a commit, the same way staging does. The factory never deploys anything itself. It proposes a release once a goal is done and staging has been quiet, it starts a workflow when the owner taps a button (with the GitHub access it already has), and it reads the marker back to tell Slack. A checklist that the factory verifies against GitHub shows what each app still needs.

**Tech Stack:** Factory: Node 24, `node:sqlite`, Zod, Vitest, Biome, Slack Socket Mode. Template: GitHub Actions, Wrangler (D1 Time Travel, `wrangler rollback`), EAS CLI (Update, Build, Submit).

**Spec:** `docs/superpowers/specs/2026-12-17-production-setup-design.md`, sections "Three places per app", "Who holds which credential", "1. Setup, once per app" and "2. Release", plus the Scope line about `src/releases/automatic.ts`. Overview: `2026-12-17-app-workflow-overview.md`. This plan builds on project 2, the template and the staging release path (PR #174).

**Split:** Project 3 is three plans. This is **3a, setup and release**. **3b, watching production** (error summaries, uptime, the daily usage check against free limits, and the read-only Cloudflare, Expo and Resend tokens it needs) and **3c, first store launch** (store pages, screenshots, reviewer account, submitting for Apple's review and following it) come later.

## Rulings made in writing this plan (spec gaps and deviations)

- The factory composes the release proposal from facts: a goal done, its commit fine on staging, and quiet since. The lead model is not asked. The proposal is posted as the lead's message, and only the owner's tap releases. Why: it is deterministic, testable and cannot be talked into anything.
- "Quiet on staging" means three things. The newest announced staging commit has an `ok` marker. No failed staging marker has been announced since the candidate. The candidate was announced at least 60 minutes ago. Error rates join this rule in 3b.
- The first proposal for an app whose production is not set up carries **Set up production** instead of **Release**. When setup's marker is `ok`, the same proposal is posted again with **Release**. Setup is never started without a tap.
- The live checks are `GET <production api>/health`, which must return `{"ok":true}`, and for a web app `GET <production web>/`, which must return 200. Each is tried 5 times, 10 seconds apart. Sign-in is checked only once it is switched on, which happens in a later goal.
- The version comes from the Conventional Commit subjects between the last production release and the proposed commit, read from GitHub's compare. It uses the existing `bumpFor`, `nextVersion` and `releaseNotes` (`src/releases/plan.ts`). Anything that is neither a feature nor a fix counts as a patch, because the owner asked for a release. The first version is `1.0.0`. The factory creates the GitHub release and its `v<version>` tag at that commit after a successful release.
- A production phone build is made only when the native fingerprint differs from the last production marker's. It is then uploaded to App Store Connect with `eas build --auto-submit`. Submitting for Apple's review, and Apple's answer, belong to 3c. Slack says "uploaded to App Store Connect".
- Production runs on `workers.dev` addresses until the owner buys a domain. The spec says domains are asked for later.
- Staging still has no per-PR previews (project 2 removed them because PR code must not get secrets), and its address is `workers.dev`, not the owner's domain.
- Production names: Worker `<slug>-api-production`, web `<slug>-web-production`, D1 `<slug>-production`, bucket `<slug>-production-files`. These come from `names.mjs` with stage `production`, as staging uses `staging`.
- The production `BETTER_AUTH_SECRET` is made inside `setup-production.yml` (once, never overwritten), the way staging makes its own. The factory never holds it, so it cannot leak from the factory.

## Global Constraints

- Nothing reaches production without the owner's tap: `release.yml` and `restore-database.yml` are `workflow_dispatch` only, and the factory dispatches them only from a Slack click by the saved owner. `setup-production.yml` is the same.
- Production credentials are used only inside the app repository's workflows. The factory, agents, Slack, logs, audit entries and pull requests never see a secret value.
- Database changes in a release only add (new tables, new columns, new indexes). The template's `npm run check` refuses any other migration statement.
- Every workflow input is validated in its first step before use: `sha` matches `^[0-9a-f]{40}$` and is an ancestor of `origin/main`; `version` matches `^\d{1,6}\.\d{1,6}\.\d{1,6}$`; `bookmark` matches `^[A-Za-z0-9-]{1,128}$`. Inputs reach `run:` scripts only through `env:`.
- Workflow permissions: `contents: read` everywhere except the one job that posts the marker (`contents: write`, no install, no repository code beyond `scripts/`). Concurrency group `production`, `cancel-in-progress: false`, shared by all three production workflows.
- Free plans only. Nothing paid is created.
- Factory code: SQL only in `src/storage`; code loaded by the worker or a loop must be type-strip safe (relative imports end in `.ts`, no enums); Zod on every body and row; plain-words comments. The repository is public: no machine names or tokens. Commits are Conventional Commits with no tool names or attribution lines.
- Template pins exact versions; actions pinned by version tag, as in project 2.

## Review Focus

- A Release tap for a commit that is no longer on `main` (for example after a force-push) must refuse in the workflow's first step. Nothing is deployed and the marker says why.
- A tap that arrives twice (Slack retry, double tap) must start one run. A tap on a proposal that was declined or overtaken must say so and start nothing.
- A release whose live check fails must roll back the Worker and the phone update, leave the database as it is, and offer **Restore database**. The offer must say what would be undone: everything written since the restore point's time.
- A migration that drops, renames, deletes or updates rows must fail the template check, with the file and line named.
- An app repository must refuse the automatic release setting, both through the dashboard API and inside `releaseAutomatically`.

---

## Part A: the template (`templates/app/`)

### Task A1: Production marker and add-only migrations check

**Files:**
- Create: `scripts/production-marker.mjs`, `scripts/production-marker.test.mjs`, `scripts/check-migrations.mjs`, `scripts/check-migrations.test.mjs`
- Modify: `package.json` (`check` runs `check-migrations.mjs`), `README.md`, `AGENTS.md`

**Interfaces:**
- Produces: `node scripts/production-marker.mjs '<json>'` prints `<!-- factory-production {json} -->`. The JSON is `{ step: "setup"|"release"|"restore", ok: boolean, version?: string, kind?: "update"|"build"|"none", rolledBack?: boolean, bookmark?: string, bookmarkAt?: string (ISO time), reason?: string (≤300, cut), fingerprint?: string (≤128) }`. `<`, `>`, U+2028 and U+2029 are escaped as `release-marker.mjs` does. Exported `productionMarker(obj)` and `parseProductionMarker(text)` (last marker wins).
- Produces: `node scripts/check-migrations.mjs [dir]` exits 1 and prints `file:line: <statement start>` for any statement in `apps/api/migrations/*.sql` other than `CREATE TABLE`, `CREATE INDEX`, `CREATE UNIQUE INDEX`, `ALTER TABLE … ADD COLUMN` and `INSERT` (seed rows). It ignores comments and string literals.

- [ ] **Step 1:** Write failing node tests. Marker: round trip for each step; unknown step rejected; reason cut at 300; `-->` inside the reason cannot end the comment. Migrations: `DROP TABLE x;` at line 3 → exit 1 naming `0002_x.sql:3`; `ALTER TABLE a RENAME TO b`, `ALTER TABLE a DROP COLUMN c`, `DELETE FROM`, `UPDATE` → fail; `CREATE TABLE`, `ADD COLUMN`, `CREATE INDEX`, a `-- DROP` comment and a `'DROP'` string literal → pass; the real `0001_init.sql` passes.
- [ ] **Step 2:** Run `node --test scripts/production-marker.test.mjs scripts/check-migrations.test.mjs`; expect FAIL.
- [ ] **Step 3:** Implement both scripts and add `node scripts/check-migrations.mjs` to `check`. Document the add-only rule ("remove or rename in a later release, once no running code uses the old shape") in README and AGENTS.md.
- [ ] **Step 4:** Run `npm run check`; expect PASS. Commit `feat: production marker and add-only migrations in the app template`.

### Task A2: Set up production workflow

**Files:**
- Create: `.github/workflows/setup-production.yml`, `apps/api/wrangler.production.jsonc`, `apps/web/wrangler.production.jsonc` (`# web`-free JSONC; the renderer drops `apps/web` entirely when there is no web app)
- Modify: `scripts/workflows.test.mjs`, `README.md` (Workflows section)

**Interfaces:**
- Consumes: A1 `production-marker.mjs`; `names.mjs`.
- Produces: `setup-production.yml`, a `workflow_dispatch` with no inputs. It runs on the default branch head and is safe to run again. It creates `<slug>-production` and `<slug>-production-files` when missing, the same way `setup-staging.yml` does. It deploys the API with a temporary config in which `production-database-id` is replaced by the real ID, sets `BETTER_AUTH_SECRET` once, and sets `RESEND_API_KEY` when present. For web it builds with `vite build` and deploys `apps/web` with `wrangler.production.jsonc`. A `marker` job posts `production-marker` `{step:"setup", ok, reason?}` on `$GITHUB_SHA`. Reasons are fixed sentences, as in staging.yml.

- [ ] **Step 1:** Extend `workflows.test.mjs` with failing assertions:
  - `setup-production.yml` is `workflow_dispatch` only, with workflow-level `contents: read`.
  - Only the `marker` job has `contents: write`.
  - Concurrency group `production`, `cancel-in-progress: false`.
  - No `${{ github.event.* }}` inside any `run:`.
  - No `pull_request` trigger.
  - Every wrangler command uses a `production` config or a `-production` name, never a staging one.
  - Both production wrangler files name `{{slug}}-…-production`.
- [ ] **Step 2:** Run `node --test scripts/workflows.test.mjs`; expect FAIL.
- [ ] **Step 3:** Write the workflow and the two config files. API production config: `vars.AUTH_ENABLED` is `"false"`, the D1 `database_id` is `"production-database-id"`, the bucket is `{{slug}}-production-files`. Look up current Wrangler docs (Context7) for `d1 create`, `r2 bucket create` and `secret put --name`.
- [ ] **Step 4:** Run `npm run check`; expect PASS. Commit `feat: set up production from the app repository`.

### Task A3: Release workflow

**Files:**
- Create: `.github/workflows/release.yml`, `scripts/live-check.mjs`, `scripts/live-check.test.mjs`
- Modify: `scripts/workflows.test.mjs`, `README.md`

**Interfaces:**
- Consumes: A1 marker, A2 configs, `fingerprint.mjs`, `last-marker.mjs` (extended with `--production` to read the last `factory-production` marker of step `release` with `ok:true` and a fingerprint, from the Actions bot only).
- Produces: `release.yml`, a `workflow_dispatch` with inputs `sha` and `version` (both required strings). Its steps:
  1. Validate the inputs (Global Constraints). Check out `sha` with `fetch-depth: 0`. Refuse unless `git merge-base --is-ancestor "$SHA" origin/main`.
  2. `npm ci` and `npm run check` on that commit.
  3. Record a restore point: `wrangler d1 time-travel info <db> --json` gives the bookmark and its time. Record the current Worker version from `wrangler deployments list --json`, and the current production update group from `eas-cli update:list --branch production --json --limit 1`, or none.
  4. `wrangler d1 migrations apply <db> --remote`, then deploy the API (and web) with production configs.
  5. Phone: compare the fingerprint with the last production release marker's. If they match, run `eas-cli update --branch production --message "v$VERSION"`. Otherwise, when the App Store Connect secrets are present, run `eas-cli build --platform ios --profile production --non-interactive --auto-submit`. Without those secrets, `kind:"none"`, the reason says to add the key, and the release still counts.
  6. `node scripts/live-check.mjs <api url>/health [<web url>/]`, with the URLs taken from the deploy output.
  7. If a check fails after deploying: `wrangler rollback <previous version id>` for the API (and web), and republish the previous update group when there was one (`eas-cli update:republish --group <id> --branch production`). Then `rolledBack:true`. The database is never restored here.
  8. The `marker` job posts `{step:"release", ok, version, kind, rolledBack?, bookmark, bookmarkAt, fingerprint?, reason?}` on `sha`.

  `live-check.mjs` exits 0 only when every URL answers as described in the rulings. It tries each up to 5 times, 10 seconds apart; tests inject a fetcher and a zero delay.

- [ ] **Step 1:** Write failing tests.
  - `live-check`: a health answer of `{"ok":true}` passes; `{"ok":false}`, 500 and a network error fail after 5 tries; a web 200 passes.
  - `workflows.test.mjs`:
    - inputs are validated before any other step uses them;
    - the `merge-base --is-ancestor` check comes before install;
    - the restore point step comes before the migrations step;
    - the rollback step runs only when the live check failed after the deploy;
    - every `eas`/`expo` step sets `APP_VARIANT=production`;
    - the `production` concurrency group;
    - only `marker` has `contents: write`;
    - inputs reach `run:` only through `env:`.
  - `last-marker --production`: ignores staging markers and non-bot authors.
- [ ] **Step 2:** Run the node tests; expect FAIL.
- [ ] **Step 3:** Implement. Check current docs (Context7) for `wrangler d1 time-travel info`, `wrangler deployments list`/`wrangler rollback`, `eas update:list` and `eas update:republish` output shapes. Where a shape cannot be confirmed, parse defensively, stop with a fixed reason rather than guess, and add the item to the README's "Unproven" list.
- [ ] **Step 4:** Run `npm run check`; expect PASS. Commit `feat: release a tapped commit to production with a restore point and rollback`.

### Task A4: Restore database workflow

**Files:**
- Create: `.github/workflows/restore-database.yml`
- Modify: `scripts/workflows.test.mjs`, `README.md`

**Interfaces:**
- Produces: `restore-database.yml`, a `workflow_dispatch` with inputs `bookmark` and `sha` (the released commit the restore answers). It validates both, runs `wrangler d1 time-travel restore <slug>-production --bookmark "$BOOKMARK"`, and posts `{step:"restore", ok, bookmark, reason?}` on `sha`.

- [ ] **Step 1:** Failing workflow tests:
  - inputs are validated first and passed through `env:`;
  - the only D1 command is a time-travel restore against the production database;
  - the `production` concurrency group is used;
  - only `marker` writes.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run check`; expect PASS. Commit `feat: restore the production database on the owner's tap`.

---

## Part B: the factory

### Task B1: Production marker parser and production state store

**Files:**
- Create: `src/releases/production-marker.ts`, `src/storage/migrations/068-app-production.ts` (listed in `index.ts`), `src/storage/app-production.ts`, `test/app-production.test.ts`, `test/production-marker.test.ts`
- Modify: `src/storage/repositories.ts` (`setAutoRelease` throws `AppRepositoryAutoReleaseError` for `app_template = 1`; `autoReleasing()` leaves app repositories out), `src/server/admin/repositories.ts` (the error becomes a 409 with a plain message), `test/automatic-release.test.ts` or the existing repositories admin test

**Interfaces:**
- Produces: `parseProductionMarker(text)`, `lastProductionMarker(comments: RepoComment[], step)`, which trusts only author `github-actions[bot]` with `bot === true`. Same shape as A1. A test feeds it the output of `templates/app/scripts/production-marker.mjs`.
- Produces: migration 068, which is idempotent and comes with a test that upgrades a v67 database.
  - Table `app_production` (`repository_id` PK, `setup_state` `none|starting|done|failed`, `setup_sha`, `setup_started_at`).
  - Table `app_production_releases`:
    - `id` TEXT PK, `repository_id`, `goal_id` (UNIQUE with `repository_id`), `sha`, `version`, `notes`, `database_change` (plain text);
    - `state`, one of `proposed|declined|superseded|releasing|released|rolled_back|failed`;
    - `proposed_at`, `tapped_at`, `finished_at`;
    - `kind`, `bookmark`, `bookmark_at`, `reason`;
    - `restore_state`, one of `none|offered|restoring|restored|failed`.
  - On `repositories`, the columns `last_ok_sha`, `last_ok_at` and `last_failed_at`, which B2 uses.
- Produces: `AppProductionStore`:
  - `production(repositoryId)`
  - `markSetupStarting(repositoryId, sha, at): boolean` — false when it is already `starting` or `done`
  - `markSetup(repositoryId, ok: boolean)`
  - `propose(input): ProductionRelease | null` — null when that goal already has one; it marks earlier `proposed` rows of the repository `superseded`
  - `tap(id, at): ProductionRelease | null` — only from `proposed`, so a second tap gets null
  - `decline(id)`
  - `finish(id, result)`
  - `offerRestore(id)`
  - `startRestore(id): boolean`
  - `finishRestore(id, ok)`
  - `open(): ProductionRelease[]` — rows in `releasing` or `restoring`, and setups in `starting`
  - `lastReleased(repositoryId)`

- [ ] **Step 1:** Write failing tests:
  - the store's state transitions, including a second `tap` returning null and `propose` superseding;
  - migration upgrade and re-run;
  - the parser against the template script output, a forged human comment, and last-wins;
  - `setAutoRelease(appRepo, true)` throws and the API answers 409;
  - `releaseAutomatically` never picks an app repository, even if its `auto_release` column is 1.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run targeted tests, then `npm test`, lint and typecheck; expect PASS. Commit `feat: keep production state for app repositories`.

### Task B2: Proposals

**Files:**
- Create: `src/releases/production-proposal.ts`, `test/production-proposal.test.ts`
- Modify: `src/releases/commits.ts` (`compare(owner, name, base, head)` returning `{ commits: {sha,title}[], files: {path,status}[] }`, and `file(owner, name, path, sha)` returning text), `src/storage/app-releases.ts` (read and write `last_ok_sha`, `last_ok_at`, `last_failed_at`, added by B1's migration), `src/server/release-watch.ts` (record them)

**Interfaces:**
- Produces: `describeMigrations(files: {path: string; text: string}[]): string`. Plain words, for example "Adds the table habits and the column streak on entries. Deletes nothing." For no files it returns "No database change." Anything outside the add-only set reads "Changes the database in a way a release must not: <file>." (The template check should already have refused it.)
- Produces: `proposeReleases(deps): Promise<void>`. For each app repository, it takes goals whose progress is `done` and that have no proposal. The candidate is `last_ok_sha` when the quiet rule holds (see Rulings). It builds the version and notes from `compare(lastReleased?.sha ?? root, candidate)`, the database change from the added `apps/api/migrations/*.sql`, and calls `store.propose`. A repository that GitHub cannot read is logged by status words only and skipped.

- [ ] **Step 1:** Write failing tests with fakes:
  - a done goal with a quiet ok commit is proposed once, and a second round adds nothing;
  - a failure announced after the candidate means no proposal;
  - the candidate announced 59 minutes ago means no proposal, and 61 minutes means proposal;
  - a goal not done means no proposal;
  - version: `feat` → minor, only `chore` → patch, first → `1.0.0`;
  - the `describeMigrations` cases;
  - a hostile commit subject stays plain in the notes;
  - one unreadable repository does not stop another.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement, reusing `bumpFor`, `nextVersion` and `releaseNotes`. The `changeType` comes from parsing each subject with `src/delivery/conventional.ts`.
- [ ] **Step 4:** Run tests; expect PASS. Commit `feat: propose a production release when a goal is done and staging is quiet`.

### Task B3: Slack: proposal, taps and results

**Files:**
- Modify: `src/slack/messages.ts` (`proposalMessage`, `productionResultMessage`, `restoreResultMessage`), `src/slack/handle.ts` (action ids `release`, `not_yet`, `set_up_production`, `restore_database`; each awaited like `approve_brief`), `src/storage/slack.ts` (pending kind `production`, keyed by release id; posted once per state that needs the owner), `src/server/slack-chat.ts` (wiring), `src/scm/github-secrets.ts` (`dispatchWorkflow` gains `inputs?: Record<string,string>`, each key `^[a-z_]{1,32}$` and value ≤ 200 characters; the body is `{ ref, inputs }`)
- Test: `test/slack-production.test.ts`, `test/github-secrets.test.ts` (extend)

**Interfaces:**
- Consumes: B1 store, B2 proposals.
- Produces: proposal text. Plain words, the title and notes as plain text, `verbatim` only for links:
  - "<App> v<version> is ready for production." Then what changed (the notes' bullets, at most 10 and then "and N more"), the staging result, and the database change.
  - When staging has moved on since: "Staging has newer commits; Release still sends this one."
  - Buttons: **Release** and **Not yet**, or **Set up production** and **Not yet** when production is not set up.
- **Release** tap (owner only):
  1. `store.tap`; null → "This was already dealt with…".
  2. `dispatchWorkflow({workflow:"release.yml", ref: defaultBranch, inputs:{sha, version}})` with the sign-in token used at approval.
  3. On a dispatch error: back to `proposed` and say so.
  4. Reply "Releasing v<version>. I'll tell you how it went."
- **Set up production** tap: `markSetupStarting` (false → "already started"), dispatch `setup-production.yml`, then "Setting up production. I'll post the release again when it's ready."
- **Not yet**: `decline`; "Fine. I'll propose again after the next goal."
- **Restore database** tap: `startRestore`, then dispatch `restore-database.yml` with `{bookmark, sha}`.
- Audit entries name the app, version and action, never a token.

- [ ] **Step 1:** Write failing tests:
  - each button by the owner does exactly one dispatch with the right inputs;
  - a second click on the same message dispatches nothing;
  - a click by someone else is ignored;
  - a dispatch failure leaves the proposal tappable and the message says so;
  - the proposal message escapes `<!channel>` in notes;
  - the "staging has moved on" line appears when `last_ok_sha` ≠ the proposal sha;
  - `dispatchWorkflow` rejects a bad input key or value and sends `inputs` in the body.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run tests; expect PASS. Commit `feat: release, set up production and restore from Slack`.

### Task B4: Production watcher

**Files:**
- Create: `src/server/production-watch.ts`, `test/production-watch.test.ts`
- Modify: `src/server/claim-maintenance.ts` (the release round also runs `watchProduction` and `proposeReleases`, each in its own try), `src/releases/github.ts` (release creation at a given sha: `create(…, { target: sha })` is already allowed)

**Interfaces:**
- Produces: `watchProduction(deps)`. For each `store.open()` item, it reads the comments on its sha and looks for the matching step's production marker.
  - **Setup:** ok → `markSetup(true)` and re-post the waiting proposal with **Release**; failed → `markSetup(false)`, and Slack says why and that tapping again tries again.
  - **Release ok:** `finish(released)`, create the GitHub release `v<version>` at the sha with the notes, and post "v<version> is live. <kind words>", where `build` reads "Uploaded to App Store Connect".
  - **Release with `rolledBack`:** `finish(rolled_back)`, then `offerRestore`. Post "v<version> failed its live check, so the previous version was put back. The database was not restored." The **Restore database** button explains that it would undo everything written since `<bookmarkAt>`.
  - **Release failed and not deployed:** "nothing changed in production" plus the reason.
  - **Restore:** "The database is back to <bookmarkAt>." or the failure reason.
  - **No marker after 75 minutes from the tap:** `failed`, "No result from the release workflow; check it on GitHub." with the Actions link.
  - A failed Slack post is retried next round (state unchanged); a GitHub release creation failure is logged and does not undo `released`.

- [ ] **Step 1:** Write failing tests with fakes, one per branch above. Also cover: a marker from a non-bot is ignored; one bad repository does not stop the others; nothing is announced twice.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement and wire it into the minute round.
- [ ] **Step 4:** Run `npm test`, lint, typecheck and build; expect PASS. Commit `feat: tell Slack how each production step went`.

### Task B5: Setup checklist

**Files:**
- Create: `src/releases/app-checklist.ts`, `test/app-checklist.test.ts`
- Modify: `src/slack/handle.ts` (`status <app>` is awaited; plain `status` is unchanged), `src/server/admin/` (a `GET /api/repositories/:id/checklist` handler, for app repositories only), the dashboard repository view (a "Setup" card listing the items), `docs/api.md`

**Interfaces:**
- Produces: `appChecklist(repository, github): Promise<{ item: string; state: "done" | "owner" | "factory" | "failed"; detail?: string }[]>`. Every item is checked against GitHub on each call, never from memory:
  1. Each required Actions secret is set (secret **names** from the Actions secrets API). A missing one is `owner`, with the Settings → Shared by every app link.
  2. The Expo project ID is filled: `apps/mobile/app.config.ts` on the default branch no longer contains `EAS_PROJECT_ID_PLACEHOLDER`.
  3. Staging is set up: the latest `setup-staging.yml` run concluded `success`.
  4. The last staging marker is `ok`.
  5. The App Store Connect key is set (the three names).
  6. Production is set up: the last `setup` production marker is `ok`.
  7. The last production release state.
- An unreadable item is `failed` with status words, and the rest are still shown.

- [ ] **Step 1:** Write failing tests:
  - each item in each state with fakes;
  - `status <app>` for an unknown app lists the app repositories;
  - the dashboard handler returns 404 for a non-app repository;
  - no secret value is requested or returned (names only).
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`, lint, typecheck and build; expect PASS. Commit `feat: a setup checklist the factory checks itself`.

### Task B6: Playbook, docs and hand-over

**Files:**
- Modify: `playbook/app.md` (the add-only migrations rule; production is reached only by the owner's tap; agents never touch the production workflows' secrets), `docs/notifications.md`, `docs/deployment.md`, `docs/architecture.md`, `docs/HANDOFF.md` (map row "Production setup and release"; an unproven list covering the D1 Time Travel bookmark output, `wrangler rollback` of a static-assets Worker, EAS `update:list`/`update:republish` output, `--auto-submit` with an App Store Connect key, `GITHUB_TOKEN` posting the marker on a dispatched run's input sha), `docs/progress.md`

- [ ] **Step 1:** Update the pages in plain words.
- [ ] **Step 2:** Run `npm test`, lint, typecheck and build, and `npm run check` in `templates/app`; expect PASS. Commit `docs: describe production setup and release`.
