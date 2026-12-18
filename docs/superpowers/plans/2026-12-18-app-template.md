# App Template and Release Path Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new product's repository starts from one tested Expo + Cloudflare template, and every merge to its main branch reaches staging and the owner's iPhone, with a Slack message saying what changed.

**Architecture:** The template lives in this repository under `templates/app/` and is checked by its own `npm run check` (run in this repo's CI so it cannot rot). On approval the factory renders it (placeholders filled, `apps/web` dropped if unwanted), commits it together with `design/` to the new repository, copies the shared secrets into that repository's Actions secrets and starts its staging setup workflow. After each merge the repository's own workflow deploys staging and ships an Expo update or a TestFlight build, then leaves a marker comment on the commit; the factory reads it and tells Slack.

**Tech Stack:** Factory: Node 24, Next.js, `node:sqlite`, Zod, Vitest, Biome, `libsodium-wrappers` (new, for GitHub's sealed secrets). Template: npm workspaces, TypeScript, Expo + Expo Router, Hono on Cloudflare Workers, D1, R2, Better Auth, Resend, Vitest (`@cloudflare/vitest-pool-workers` for the API), React Native Testing Library, Playwright, Maestro, EAS (Build, Submit, Update).

**Spec:** `docs/superpowers/specs/2026-12-17-app-template-design.md` (overview: `2026-12-17-app-workflow-overview.md`; builds on the merged design stage, `src/server/product-approval.ts`).

## Global Constraints

- Free plans only (Cloudflare, Expo, Resend). Nothing in a merge may create a bill. App repositories are public; nothing secret or personal goes in them.
- Template layout: `apps/mobile`, `apps/web`, `apps/api`, `packages/shared`, `packages/ui`, `design/`. One folder per feature in each app: `src/features/<feature>/` with `*.screen.tsx`, `use-*.ts`, `*.logic.ts`, tests beside them.
- Business rules only in `*.logic.ts` or `packages/shared`; data shapes only in `packages/shared`; the database only in `apps/api` through numbered migrations that only add; no import of another feature's inside files.
- One command, `npm run check`, runs format, lint, type check and all tests. CI runs the same on every pull request; Maestro and Playwright flows run after a merge to main, not on pull requests.
- Better Auth is used only behind the app's own `auth` module; email goes through a `mailer` interface with a Resend implementation. Both ship tested against fakes and switched off. No passwords.
- Data on the phone first: goal 1 works with sample data and no API calls. Developer screen with fake data and jump-to-state, left out of production builds.
- Staging app: its own bundle ID (`<bundle id>.staging`) on the `staging` update channel. EAS builds only when the native fingerprint changed.
- Secrets never go through Slack; the owner is asked at the step that needs them, with a link to the dashboard page. No agent sees a shared secret.
- Factory code: SQL only in `src/storage`; worker/gateway-loaded code is type-strip safe (no enums, `.ts` import suffixes); Zod on every body and row; plain-words comments; public repo, so no machine names or tokens. Commits are Conventional Commits with no tool names or attribution lines.

## Review Focus

- A pull request that changes only a test, only docs, or only generated files must not trip the test-change check; one that changes code under `src/` with no test change, and a title not starting `docs:` or `style:`, must.
- A feature importing `../other-feature/internal.ts`, or any app but `apps/api` importing the D1 binding or a SQL file, must fail the structure check, with the file and line in the message.
- A product whose name contains dots, dashes or capitals must still get a valid bundle ID and Worker name.
- Approval with a shared secret missing must stop before anything is created on GitHub and say which secret and where to enter it.
- A failed approval retried must not create a second repository or leave a half-set secret list (puts are overwrites).
- A staging run that fails must produce a Slack message that says so and that the phone stays on the last good version; the same commit must never be announced twice.

---

## Part A: the template (`templates/app/`)

Each task ends with `cd templates/app && npm run check` green (from Task A2 on). Look up current Expo, Better Auth, Hono, Wrangler and vitest-pool-workers docs before writing config; pin exact versions in `package.json`.

### Task A1: Workspace root, shared package, placeholder rendering

**Files:**
- Create: `templates/app/package.json` (workspaces `apps/*`, `packages/*`; script `check`), `templates/app/tsconfig.base.json`, `templates/app/biome.json`, `templates/app/.gitignore`, `templates/app/packages/shared/` (`package.json`, `src/index.ts`, `src/sample.ts`, `src/sample.test.ts`), `templates/app/README.md`
- Test: `templates/app/packages/shared/src/sample.test.ts`

**Interfaces:**
- Produces: placeholders `{{name}}` (repository name), `{{displayName}}`, `{{bundleId}}`, `{{owner}}` used in any text file under `templates/app/`; `packages/shared` exports `SampleItem` (zod schema + type) and `sampleItems(): SampleItem[]`; `npm run check` = `biome check . && tsc -b && vitest run` across workspaces.

- [ ] **Step 1:** Write `sample.test.ts`: `sampleItems()` returns at least 3 items that all parse with `SampleItem`.
- [ ] **Step 2:** Run it; expect FAIL (module missing).
- [ ] **Step 3:** Implement `SampleItem` and `sampleItems()` in `packages/shared/src/`; wire the root `check` script so one command covers every workspace.
- [ ] **Step 4:** Run `npm install && npm run check` in `templates/app`; expect PASS. Commit `feat(template): workspace root and shared package`.

### Task A2: Structure and test-change checks

**Files:**
- Create: `templates/app/scripts/check-structure.mjs`, `templates/app/scripts/check-structure.test.mjs`, `templates/app/scripts/check-tests-changed.mjs`, `templates/app/scripts/check-tests-changed.test.mjs`
- Modify: `templates/app/package.json` (`check` also runs `node scripts/check-structure.mjs`; add `check:tests-changed`)

**Interfaces:**
- Produces: `findStructureProblems(files: {path: string; text: string}[]): {path: string; line: number; message: string}[]`; `testChangeProblem(input: {title: string; changed: string[]}): string | null`. Both scripts export these as functions and run as CLIs only when executed directly.

- [ ] **Step 1:** Write failing tests. Structure: a file in `apps/mobile/src/features/a/` importing from `../b/x.ts` yields one problem naming the line; the same import via `packages/shared` yields none; `apps/web` importing `cloudflare:workers` or a path under `apps/api/migrations` yields a problem; `apps/api` doing both yields none. Test-change: title `docs: x` with only `README.md` changed → `null`; `feat: x` with `apps/api/src/a.ts` only → a message; same plus `apps/api/src/a.test.ts` → `null`; `style: x` with code only → `null`; a change only to `*.test.*`, lockfiles or `design/` → `null`.
- [ ] **Step 2:** Run them; expect FAIL.
- [ ] **Step 3:** Implement both with plain Node (no dependencies): scan imports with a regex over `import … from "…"` and `require(…)`, resolve relative paths, compare the `features/<name>` segment. `check-tests-changed.mjs` reads `PR_TITLE` and `git diff --name-only origin/main...HEAD` when run as a CLI.
- [ ] **Step 4:** Run `npm run check`; expect PASS. Commit `feat(template): structure and test-change checks`.

### Task A3: API Worker with the auth and mailer seams

**Files:**
- Create: `templates/app/apps/api/` (`package.json`, `wrangler.jsonc` with D1 and R2 bindings named `DB` and `FILES` and `name = "{{name}}-api-staging"`, `migrations/0001_init.sql`, `src/index.ts`, `src/features/health/health.route.ts`, `src/features/health/health.route.test.ts`, `src/auth/auth.ts`, `src/auth/auth.test.ts`, `src/mailer/mailer.ts`, `src/mailer/resend.ts`, `src/mailer/fake.ts`, `src/mailer/mailer.test.ts`, `vitest.config.ts`)

**Interfaces:**
- Produces: `GET /health` → `{ ok: true }`; `Mailer = { send(message: { to: string; subject: string; text: string }): Promise<void> }`; `createResendMailer(apiKey: string, fetcher?: typeof fetch): Mailer`; `createFakeMailer(): Mailer & { sent: Message[] }`; `createAuth(options: { enabled: boolean; mailer: Mailer; … }): Auth` where `enabled: false` makes every auth route answer 404 `{ error: "sign_in_is_off" }`, and `enabled: true` uses Better Auth with Apple, Google and email-code plugins (no password).

- [ ] **Step 1:** Write failing tests in the Workers pool: health returns 200; `createAuth({enabled:false})` routes answer 404; the Resend mailer posts to `https://api.resend.com/emails` with the bearer key and never logs it (fake fetcher); with `enabled: true` and the fake mailer, requesting an email code sends exactly one message containing a 6-digit code.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement. The auth module is the only file importing Better Auth. `0001_init.sql` holds Better Auth's tables. Config reads secrets from Worker bindings, never from code.
- [ ] **Step 4:** `npm run check`; expect PASS. Commit `feat(template): API worker with auth and mailer behind interfaces`.

### Task A4: Mobile app with a feature, sample data and the developer screen

**Files:**
- Create: `templates/app/apps/mobile/` (`package.json`, `app.config.ts`, `eas.json`, `app/_layout.tsx`, `app/index.tsx`, `app/dev.tsx`, `src/features/home/home.screen.tsx`, `use-home.ts`, `home.logic.ts`, `home.logic.test.ts`, `home.screen.test.tsx`, `src/dev/` (generators, `dev-enabled.ts`), `maestro/smoke.yaml`), `templates/app/packages/ui/` (`package.json`, `scripts/build-tokens.mjs`, `scripts/build-tokens.test.mjs`, `src/tokens.ts` generated)

**Interfaces:**
- Produces: `app.config.ts` reads `APP_VARIANT` (`staging` | `production`): bundle ID `{{bundleId}}` plus `.staging`, name `{{displayName}}` plus ` (staging)`, update channel `staging`, runtime version policy `fingerprint`; `devEnabled(): boolean` true only when `APP_VARIANT !== "production"`; `buildTokens(json): string` turns `design/tokens.json` into `packages/ui/src/tokens.ts`; `home.logic.ts` exports a pure function over `SampleItem[]` used by the screen.

- [ ] **Step 1:** Failing tests: `home.logic.test.ts` on its pure function; `home.screen.test.tsx` renders the screen with sample data and finds the first item's text (React Native Testing Library, no network); `devEnabled` false when `APP_VARIANT=production`; `buildTokens` on a small tokens fixture yields the expected exports and rejects a colour that is not a hex string.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement. The home screen is thin: it calls `useHome()`, which loads `sampleItems()`; no API client yet. The developer route renders only if `devEnabled()`. The Maestro file opens the app and asserts the first sample item.
- [ ] **Step 4:** `npm run check`; expect PASS. Commit `feat(template): mobile app with sample data and developer screen`.

### Task A5: Web app (removable)

**Files:**
- Create: `templates/app/apps/web/` (`package.json`, `vite.config.ts`, `wrangler.jsonc` with `name = "{{name}}-web-staging"`, `src/main.tsx`, `src/features/home/` (same four-file shape), `src/dev/DevPage.tsx`, `e2e/smoke.spec.ts`, `playwright.config.ts`)

**Interfaces:**
- Produces: a Vite React app that builds to `apps/web/dist` for Cloudflare static assets; `/dev` page present only when `import.meta.env.MODE !== "production"`. Removing `apps/web` leaves `npm run check` green (the root workspace globs, the CI files and the structure check must not name it).

- [ ] **Step 1:** Failing tests: the home logic test, a Testing Library test of the home screen with sample data, and a test that the dev page module reports itself disabled in production mode.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement. The Playwright spec opens `/` and asserts the first sample item; it is not part of `check`.
- [ ] **Step 4:** Run `npm run check`; also delete `apps/web` in a scratch copy and run `npm run check` there; both PASS. Commit `feat(template): web app`.

### Task A6: Workflows, native fingerprint and release scripts

**Files:**
- Create: `templates/app/.github/workflows/ci.yml`, `staging.yml`, `setup-staging.yml`, `e2e.yml`; `templates/app/scripts/native-changed.mjs` (+ `.test.mjs`), `scripts/release-marker.mjs` (+ `.test.mjs`), `scripts/names.mjs` (+ `.test.mjs`)
- Modify: `templates/app/package.json` (scripts)

**Interfaces:**
- Produces: `decideRelease(input: { previous: string | null; current: string }): "update" | "build"` (a missing previous fingerprint means `build`); `releaseMarker(result: { kind: "update" | "build" | "none"; ok: boolean; preview?: string; reason?: string }): string` returning one line `<!-- factory-release {json} -->` (json has only those fields; `reason` is cut to 300 characters); `parseReleaseMarker(text: string): … | null`; `workerName(name: string, stage: string): string` lowercase letters, digits and dashes, at most 63 characters.
- Workflow contract: `ci.yml` (pull request) runs `npm run check`, `check:tests-changed` with `PR_TITLE`, and publishes a web build to a preview Worker whose address ends in a random 12-character suffix (unlisted, not behind a sign-in: a ruling, since putting each preview behind Cloudflare Access needs an API call per pull request that the free plan limits; the owner can tighten it later); `staging.yml` (push to main) deploys API and web, runs D1 migrations on staging, computes the fingerprint (`@expo/fingerprint`), runs `eas update --branch staging` or `eas build --profile staging --auto-submit`, then posts one commit comment containing the marker line (also on failure, `ok: false`); `setup-staging.yml` (manual) creates the D1 database, R2 bucket and Worker secrets for staging and is safe to run twice; `e2e.yml` runs Maestro (Android emulator) and Playwright after a merge. Secrets used: `CLOUDFLARE_API_TOKEN`, `EXPO_TOKEN`, `RESEND_API_KEY`, and the three App Store Connect names.

- [ ] **Step 1:** Failing tests for the three scripts: fingerprint equal → `update`, different → `build`, null → `build`; `releaseMarker` round-trips through `parseReleaseMarker`, drops unknown fields, cuts `reason`; `workerName("My_App.v2","staging")` → `my-app-v2-staging`, and a 100-character name is cut to 63 without a trailing dash.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement the scripts and write the four workflows as thin glue calling them. Keep third-party actions pinned to full commit SHAs. Validate the YAML with `actionlint` if available, otherwise `node -e` YAML parse in a test.
- [ ] **Step 4:** `npm run check`; expect PASS. Commit `feat(template): release workflows and scripts`.

### Task A7: App playbook, AGENTS.md and the template check in factory CI

**Files:**
- Create: `playbook/app.md`, `templates/app/AGENTS.md` (the same rules in short form), `test/app-template.test.ts`
- Modify: `.github/workflows/ci.yml` (new job `template`: Node from `.nvmrc`, `cd templates/app && npm ci --no-audit --ignore-scripts && npm run check`), `src/playbook/files.ts` and `src/playbook/catalog.ts` (expose `readAppPlaybook(directory)` like `readDesignPlaybook`)
- Test: `test/app-template.test.ts`

**Interfaces:**
- Produces: `readAppPlaybook(directory: string): Promise<string>` (trimmed, empty if missing, under `maxRepositoryPlaybookLength`); `playbook/app.md` states the hard rules from the spec in everyday words: failing test first and shown failing, structure rules, no mocking of own code (fakes only for payments, AI, email), build to `design/`, migrations only add, `npm run check` before finishing.

- [ ] **Step 1:** Failing test: `readAppPlaybook` returns text that is not empty, is at most `maxRepositoryPlaybookLength`, and contains "failing test", "design/" and "npm run check".
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Write the playbook, the helper and the CI job; add to `src/lead/prompt.ts` the same test-change rule for repositories whose playbook is set (the lead sends back a pull request that changes code with no test change unless its title starts `docs:` or `style:`), with a test in the lead prompt tests; read the playbook list in `readBuiltInPlaybooks` so the Playbooks page shows it (id `app`, appliesTo "jobs in app repositories").
- [ ] **Step 4:** `npm test`, `npm run lint`, `npm run typecheck`; expect PASS. Commit `feat: app playbook and template check in CI`.

---

## Part B: the factory

### Task B1: Shared secrets

**Files:**
- Modify: `src/storage/tokens.ts` (names `cloudflare`, `expo`, `resend`, `app_store_connect_key`, `app_store_connect_key_id`, `app_store_connect_issuer`; the key's value is the `.p8` file as base64, so it allows up to 4,096 characters), `src/components/pages/settings-page.tsx` (a group "Shared by every app", each with a one-line "where to get it"), `docs/deployment.md` or `docs/api.md` as fits
- Test: `test/tokens.test.ts` (extend), the settings page test beside it

**Interfaces:**
- Produces: `sharedSecretNames: readonly TokenName[]` and `missingSharedSecrets(tokens: Pick<TokenStore,"read">, needed?: readonly TokenName[]): TokenName[]` exported from `src/storage/tokens.ts`; `sharedSecretLabel(name): string` (plain words, for messages).

- [ ] **Step 1:** Failing tests: each new name stores, reads and shows only a hint; the base64 key accepts 3,000 characters and a normal token still refuses 2,000; `missingSharedSecrets` lists exactly the unset ones; the Settings page shows the group.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement; no migration needed if the table's `name` has no CHECK (verify; otherwise add migration 066, idempotent).
- [ ] **Step 4:** Targeted tests, then `npm test`; expect PASS. Commit `feat: shared secrets in Settings`.

### Task B2: GitHub Actions secrets and workflow start

**Files:**
- Create: `src/scm/github-secrets.ts`, `test/github-secrets.test.ts`
- Modify: `package.json` (add `libsodium-wrappers`, exact version), `src/auth/providers.ts` (`githubScope` gains `workflow`), `docs/deployment.md`

**Interfaces:**
- Produces: `putActionsSecrets(input: { owner: string; name: string; secrets: Record<string, string> }, token: string, fetcher?: typeof fetch): Promise<void>` (GET the repository public key, seal each value with libsodium, PUT it; throws `ActionsSecretError` whose message never contains a value or the token); `dispatchWorkflow(input: { owner: string; name: string; workflow: string; ref: string }, token: string, fetcher?: typeof fetch): Promise<void>`.

- [ ] **Step 1:** Failing tests with a fake fetcher: the PUT body carries `key_id` and an `encrypted_value` that decrypts with the test's own keypair to the original value; each secret is its own PUT; a 403 raises `ActionsSecretError` with plain words; the error text contains neither the token nor any secret value; `dispatchWorkflow` posts `{ref}` to `…/actions/workflows/<file>/dispatches`.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement; same request headers, timeout and `redirect: "error"` as `src/scm/github-create.ts`. Add the `workflow` scope, since pushing files under `.github/workflows` needs it; note in `docs/deployment.md` that the owner signs in with GitHub again once.
- [ ] **Step 4:** Run tests, typecheck, lint; expect PASS. Commit `feat: copy secrets to Actions and start workflows`.

### Task B3: Render the template

**Files:**
- Create: `src/server/app-template.ts`, `test/app-template-render.test.ts`
- Modify: `src/goals/new-project.ts` (`projectRepository` gains `web: z.boolean().default(false)`), `playbook/design.md` (one sentence: set `repository.web` true only when the product has a web app)

**Interfaces:**
- Produces: `bundleId(owner: string, name: string): string` (`app.<owner>.<name>` lowercased, every other character becomes `-`, segments never empty, never starting with a digit); `renderTemplate(input: { directory: string; owner: string; name: string; displayName: string; web: boolean }): Promise<{ path: string; bytes: Buffer }[]>` reading `templates/app/` (skipping `node_modules`, lockfile directories, `dist`, `.expo`), replacing `{{name}}`, `{{displayName}}`, `{{bundleId}}`, `{{owner}}` in text files only, and omitting `apps/web/**` plus `apps/web` mentions in root workspace and workflow files when `web` is false.

- [ ] **Step 1:** Failing tests: `bundleId("Lucas","My_App.v2")` is `app.lucas.my-app-v2`; a rendered `app.config.ts` contains the bundle ID and no `{{`; with `web: false` no path starts with `apps/web/` and the root `package.json` workspaces and `staging.yml` do not name `apps/web`; binary files (the icon) pass through unchanged; total size stays under the commit limits of `commitFiles`.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement. To keep `web: false` safe, the template marks web-only lines with a trailing `# web` or `// web` comment that the renderer drops; use that in the root files and workflows (touch Part A files as needed).
- [ ] **Step 4:** Tests, lint, typecheck; expect PASS. Commit `feat: render the app template for a product`.

### Task B4: Approval creates the app

**Files:**
- Modify: `src/server/product-approval.ts`, `src/server/admin/runtime.ts` (inject the new dependencies), `src/slack/messages.ts` and `src/server/slack-chat.ts` (the result message), `src/goals/plan.ts` (`ProductApprovalError` use only)
- Test: `test/product-approval.test.ts` (extend)

**Interfaces:**
- Consumes: B1 `missingSharedSecrets`, B2 `putActionsSecrets`/`dispatchWorkflow`, B3 `renderTemplate`/`bundleId`, A7 `readAppPlaybook`.
- Produces: `ProductApprovalDeps` gains `shared: { missing(): TokenName[]; read(name): string | undefined }`, `appFiles(input): Promise<CommitFile[]>`, `putSecrets`, `dispatch`, `setPlaybook`; `Approved` gains `app?: { bundleId: string; stagingBundleId: string }`. Behaviour for a new product only (`goal.design === "new"` and repository `NEW_PROJECT_ID`): refuse before anything is created when `missing()` is not empty ("Add the <label> in Settings → Shared by every app, then approve."); after creation set the repository playbook from `app.md`; put the secrets; make one commit holding the rendered template plus `design/…`; dispatch `setup-staging.yml`; the Slack result adds the exact name and bundle IDs to type into App Store Connect before the first phone build.

- [ ] **Step 1:** Failing tests with fakes: missing Cloudflare token → `ProductApprovalError` naming it, and `createRepository` never called; full flow → calls in order create, ensure, auto_merge, lead on, assign, setPlaybook, putSecrets, one commit whose paths include `.github/workflows/staging.yml` and `design/index.html`, dispatch, approvePhases, designs.remove; retry after `putSecrets` fails → no second `createRepository`, and the retry succeeds; an existing-repository approval is unchanged (no template, no secrets).
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement in `approve()`; secrets are copied by exact name (`CLOUDFLARE_API_TOKEN`, `EXPO_TOKEN`, `RESEND_API_KEY`, `APP_STORE_CONNECT_KEY`, `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER`). Log an audit entry naming the secret names, never values. Dispatch failure is reported as a warning in the result, not a refusal: the commit already exists and the owner can start the workflow from GitHub.
- [ ] **Step 4:** Targeted tests, then `npm test`; expect PASS. Commit `feat: new products start from the app template`.

### Task B5: Release watcher and Slack message

**Files:**
- Create: `src/storage/migrations/066-app-releases.ts` (list in `migrations/index.ts`: repositories get `app_template INTEGER NOT NULL DEFAULT 0` and `released_sha TEXT`), `src/storage/app-releases.ts`, `src/server/release-watch.ts`, `test/app-releases.test.ts`, `test/release-watch.test.ts`
- Modify: `src/scm/github.ts` or `src/releases/github.ts` (read commits since a sha and a commit's comments), `src/slack/messages.ts` (`releaseMessage`), `src/server/slack-chat.ts` and the background loop that starts merge watching, `src/server/product-approval.ts` (mark `app_template`), `docs/notifications.md`, `docs/architecture.md`

**Interfaces:**
- Produces: `AppReleaseStore { appRepositories(): {id,owner,name,defaultBranch,releasedSha}[]; markReleased(id: string, sha: string): void; markApp(id: string): void }`; `watchReleases(deps: { store; github: { commitsSince(owner,name,branch,sha|null): Promise<{sha:string;title:string}[]>; comments(owner,name,sha): Promise<string[]> }; announce(repository, release): Promise<void> }): Promise<void>` where a commit is announced once, oldest first, only after a marker comment exists or the commit is 30 minutes old; `releaseMessage(release: { title: string; kind: "update" | "build" | "none"; ok: boolean; preview?: string; reason?: string }, origin?: string): SlackText` with plain words: "Update on your phone within minutes", "A new TestFlight build is coming; Apple processing takes a while", or "Staging failed: <reason>. Your phone stays on the last good version."; the preview link is a mrkdwn `<url|Preview>` with `verbatim: true`; a title is shown as plain text.

- [ ] **Step 1:** Failing tests: store round trip; watcher announces two new commits once each in order, ignores a commit with no marker younger than 30 minutes, announces an old unmarked one as "no staging result", and does not repeat after `markReleased`; `releaseMessage` for update, build, failure and no marker; a hostile commit title with `<` or `*` stays plain text; one unreadable repository does not stop the others.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement the migration (idempotent), the store, the watcher using `parseReleaseMarker`'s same JSON shape (copy the small parser into the factory; the two are tied by a test that feeds a marker built from the template's script output), and wire it to run every minute where merge watching runs.
- [ ] **Step 4:** Targeted tests, then `npm test`, lint, typecheck, build; expect PASS. Commit `feat: tell Slack what each merge did on the phone`.

### Task B6: Docs and hand-over

**Files:**
- Modify: `docs/HANDOFF.md` (map row "App template and release path"; unproven list), `docs/progress.md`, `docs/architecture.md`, `docs/deployment.md`, `README.md` if it lists features

- [ ] **Step 1:** Update the pages in plain words: what the template is, where it lives, how `npm run check` runs in CI, the shared secrets, the sign-in re-consent for the `workflow` scope, the release marker contract, and what is unproven (a real EAS build and TestFlight run, `setup-staging.yml` against a real Cloudflare account, `libsodium` sealed secrets against real GitHub, the Maestro flow).
- [ ] **Step 2:** `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`, `node scripts/smoke-local.mjs`; expect PASS. Commit `docs: describe the app template and release path`.
