# Watching Production Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Once an app is in production, Slack tells the owner about outages within minutes and about new kinds of error, and it warns, with the cost of upgrading, before a free limit is reached. Nothing is upgraded or switched on by the factory.

**Architecture:**
- **The template:** Workers Logs is switched on in both stages. The API gets a small `/errors` route that phones report to, and the mailer logs Resend's quota headers. The setup and release markers now carry the production addresses, and the setup marker also carries the D1 database ID.
- **The factory:**
  - It checks each production address every minute itself.
  - Every 15 minutes it reads Workers Logs through Cloudflare's telemetry API and posts only error kinds it has not seen before.
  - Once a day it reads the account's usage through Cloudflare's GraphQL analytics, and Expo's through its GraphQL API. Resend's usage comes from the quota lines the mailer logged.
  - It does all of this with read-only tokens of its own that no app repository or agent ever gets.

**Tech Stack:** Factory: Node 24, `node:sqlite`, Zod, Vitest, Biome, the Slack Web API. Template: Hono on Workers, Wrangler `observability`, Expo Router and React Native's `ErrorUtils`.

**Spec:** `docs/superpowers/specs/2026-12-17-production-setup-design.md`, section "4. Watching production", plus "Who holds which credential" (the read-only tokens) and the 3a ruling that error rates join the "quiet on staging" rule. This plan builds on 3a (PR #175).

**Split:** this is **3b**. Apple review tracking (submitted, approved, rejected) belongs to **3c**, with the store launch. Apple's API gives the state but not the rejection reason, so 3c designs that message.

## Rulings made in writing this plan (spec gaps and deviations)

- **Uptime:**
  - The factory checks the addresses itself, every 60 seconds, from its own minute round. It needs no new account or token, and it notices an outage in 2–3 minutes. Cloudflare Health Checks are not on the Free plan, and UptimeRobot Free has no webhooks and checks only every 5 minutes.
  - The cost: if the factory host is down, nothing alerts. The owner already notices that, because the factory itself stops answering.
  - The checks are the 3a live checks: `GET <api>/health` must return `{"ok":true}`, and for a web app `GET <web>/` must return 200. Each gets a 10-second timeout.
  - Two failures in a row mean down. One message goes out when it goes down, and one when it is back up, with how long it was down.
- **Addresses:** the factory does not know the production addresses today. The setup and release markers gain `apiUrl` and `webUrl` (public `https` addresses, checked by pattern), and the factory stores the latest ones.
- **Errors:**
  - Workers Logs is switched on (`"observability": {"enabled": true}`) in the staging and production Worker configs. It is included in the Workers Free plan; past its daily allowance it stops taking logs and does not bill.
  - The factory reads it through `POST /accounts/{account}/workers/observability/telemetry/query` with its own read token.
  - "A new kind of error" means a fingerprint, the Worker name plus the message with digits, hex and UUIDs replaced by `#`, that this repository has not seen before.
  - Production new kinds go to Slack: one message per app per check, up to 5 kinds with counts, then "and N more".
  - Staging new kinds are only recorded. A staging error kind first seen less than 60 minutes ago now keeps a release proposal waiting. This is the 3a "error rates join this rule".
- **Phone errors:**
  - The mobile app chains React Native's global handler, and exports an Expo Router `ErrorBoundary` from the root layout.
  - Both POST `{message, stack, fatal, version, updateId}` to the app's own API `/errors`.
  - That route writes one `console.error` line tagged `phone-error`, so phone errors reach the factory through the same Workers Logs path.
  - The route takes at most 8 KB and 30 reports a minute per isolate, so a crash loop cannot eat the free request allowance.
  - Expo Observe would do this, but it needs SDK 57 and has no public read API.
- **Usage:**
  - Free limits apply to the whole Cloudflare account, not to one app. So the daily check sums the account and names the apps using the most.
  - Measured once a day:
    - Workers requests and D1 rows read and written: yesterday's full UTC day.
    - D1 and R2 storage: now.
    - R2 Class A and B operations, Resend emails this month, and Expo: the month or billing period so far.
  - Each metric warns once when it passes 70%, and once more at 90%, per period: per day for the daily metrics, per month for the monthly ones, and per 10% step for storage.
- **R2 bills past its free amount.** Workers, D1, Resend and Expo Free refuse past the limit; R2 does not. That is the one route to a bill the owner did not agree to. R2 therefore also warns at 50%, and its message says plainly that R2 charges past the free amount and what it charges.
- **The usage message is composed by the factory** from facts and a price table in code, not by the lead model, as with 3a's proposals. The message says what is filling up, which apps, what happens at the limit, and what the upgrade costs. Each price carries the date it was checked and a link to the pricing page. It suggests; the owner decides.
- **Resend:** there is no read-only Resend key. Instead, the template's mailer logs Resend's `x-resend-daily-quota` and `x-resend-monthly-quota` response headers as a `resend-quota` line, and the daily check reads the newest one per app from Workers Logs. No extra credential is needed.
- **Tokens:** two new factory-only tokens, set in Settings. Neither is a shared secret, neither is copied to repositories, and agents never see them.
  - `cloudflare_read`: a Cloudflare API token with Account Analytics Read and Workers Observability Read, nothing else.
  - `expo_read`: an Expo robot token with the viewer role.
  - The Cloudflare account is found with the read token (`GET /accounts`). There must be exactly one; otherwise the checklist says why.
- **Expo usage:** Expo has no documented usage API. The factory reads the account's update and build usage from `api.expo.dev/graphql` (the query `eas account:usage` uses). It parses defensively, and when it cannot read, the checklist and the daily message say "Expo usage could not be read". It is on the Unproven list.
- **Watching state lives in a new migration 069.** 068 has shipped.

## Global Constraints

- **Nothing is upgraded, created or switched on by the factory.** Every usage message only suggests. No usage message has a button that spends money.
- **The read tokens:**
  - The factory uses only `cloudflare_read` and `expo_read` for reading, and never the shared `cloudflare` or `expo` secrets.
  - Read tokens are never copied to a repository and never put into an agent's environment or prompt.
  - Read token values never appear in Slack, logs or API responses: names and last four characters only, as other tokens.
- **Slack text from logs (error messages, Worker names) is untrusted:**
  - it goes through the existing plain-text escaping;
  - it is cut at 200 characters per error;
  - it is never evaluated as markup.
- **Phone reports:**
  - The template's `/errors` route never echoes the request body back.
  - It logs only `message` (≤500), `stack` (≤2,000), `fatal`, `version` and `updateId`.
  - It never logs headers.
- **Cloudflare API rate limit:** at most one telemetry query per app per 15-minute check and one GraphQL query per day. A 429 waits for its `Retry-After` and is never retried in a loop.
- Factory code: SQL only in `src/storage`; loop-loaded code type-strip safe (`.ts` imports, no enums); Zod on every API response and row; plain-words comments. The repository is public. Conventional Commits with no tool names or attribution lines.
- The template pins exact versions. `npm run check` passes in `templates/app`.

## Review Focus

- **The factory restarts in the middle of an outage.** It must not post "down" again or lose the "back up" message. The state is in the database, not in memory.
- **An app whose production is not set up yet, or whose addresses are unknown,** is skipped by uptime and errors without a message.
- **A token change:**
  - The read token is removed or revoked. Every check stops quietly and logs a cause code once. The checklist shows the token item as failed. Nothing is posted every minute.
  - A token that was not working is fixed. The checks carry on from where they stopped.
- **A burst of thousands of the same error.** It is one kind, so there is one message with its count, never one message per error.
- **The day boundary and repeats:**
  - Warnings are compared in UTC days and months.
  - A warning given for a period is not given again after a restart.
  - A 70% warning followed by a 90% one gives two messages in all, not three.

---

## Part A: the template (`templates/app/`)

### Task A1: Workers Logs, the `/errors` route and the Resend quota line

**Files:**
- Modify:
  - `apps/api/wrangler.jsonc` and `apps/api/wrangler.production.jsonc`: add `"observability": {"enabled": true}`.
  - `apps/web` Worker configs only if they run a Worker script: check, and leave the static-assets-only ones alone.
  - `apps/api/src/index.ts` (route).
  - `apps/api/src/mailer/resend.ts` (quota line).
  - `README.md`.
- Create: `apps/api/src/features/errors/errors.route.ts`, `errors.route.test.ts`.

**Interfaces:**
- Produces: `POST /errors`.
  - The body is JSON `{message: string, stack?: string, fatal?: boolean, version?: string, updateId?: string}`, at most 8,192 bytes, otherwise 413.
  - Invalid JSON or a missing `message` gives 400.
  - Accepted reports return 204 with no body.
  - The route logs exactly one `console.error(JSON.stringify({kind: "phone-error", message, stack, fatal, version, updateId}))`, with `message` cut to 500 and `stack` to 2,000.
  - Past 30 reports in the current minute in this isolate it returns 429 and logs nothing.
- Produces: after each Resend send, when either header is present, `console.log(JSON.stringify({kind: "resend-quota", daily: <int|null>, monthly: <int|null>}))`. A header that is not an integer is `null`. The response body is still never read.

- [ ] **Step 1: Write failing tests.**
  - `errors.route.test.ts`: a valid report gives 204 and one logged line with `kind:"phone-error"` and the fields. A 9 KB body gives 413. Bad JSON gives 400. The 31st report in a minute gives 429. The response body is empty.
  - `mailer.test.ts`: headers `x-resend-daily-quota: 12` and `x-resend-monthly-quota: 340` log `{kind:"resend-quota",daily:12,monthly:340}`. No headers logs nothing.
  - `workflows.test.mjs` or a config test: both api Wrangler configs have `observability.enabled === true`.
- [ ] **Step 2:** Run `npm run check` in `templates/app`; expect the new tests to FAIL.
- [ ] **Step 3:** Implement. The minute counter is a module-level `{minute, count}`. Comment why: one isolate, a rough cap is enough.
- [ ] **Step 4:** Run `npm run check`; expect PASS. Commit `feat: production errors and mail quota reach Workers Logs`.

### Task A2: The phone reports its errors

**Files:**
- Create: `apps/mobile/src/errors/report.ts`, `apps/mobile/src/errors/report.test.ts`.
- Modify: `apps/mobile/app/_layout.tsx`, `README.md`.

**Interfaces:**
- Produces:
  - `reportError(error: unknown, options: {apiUrl: string, fatal: boolean, version: string, updateId: string | null, fetcher?: typeof fetch}): Promise<void>` POSTs the A1 body to `${apiUrl}/errors`. It never throws. It cuts `message` to 500 and `stack` to 2,000 before sending.
  - `installErrorReporting(options)` chains `ErrorUtils.getGlobalHandler()`: it reports, then calls the previous handler.
  - The root layout exports `ErrorBoundary`, which reports once per error and then renders Expo Router's default fallback with a retry.
  - The API address is the one the app already uses for its API (read where the app reads it now).
  - The version comes from `expo-constants`, and `updateId` from `expo-updates` (`Updates.updateId`).

- [ ] **Step 1: Write failing tests** for `reportError`:
  - the body shape;
  - cutting of long fields;
  - a fetch that rejects is swallowed;
  - a non-Error value (a string thrown) becomes `{message: String(value)}`;
  - `installErrorReporting` calls the previous handler after reporting.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement. No new dependency beyond the Expo packages already in the template. Check with Context7 that `ErrorUtils` and `Updates.updateId` exist in the template's pinned Expo SDK.
- [ ] **Step 4:** Run `npm run check`; expect PASS. Commit `feat: the phone app reports its errors to its own API`.

### Task A3: Markers carry the production addresses

**Files:**
- Modify:
  - `scripts/production-marker.mjs` and its test;
  - `.github/workflows/setup-production.yml`;
  - `.github/workflows/release.yml`;
  - `scripts/release-facts.mjs` if a new fact is needed;
  - `workflows.test.mjs`, `README.md`.

**Interfaces:**
- Produces: marker fields `apiUrl?: string`, `webUrl?: string` and `databaseId?: string`.
  - `apiUrl` and `webUrl` must match `^https://[a-z0-9.-]{1,200}$`, with no path, no port and no trailing slash.
  - `databaseId` must match `^[0-9a-f-]{36}$`.
  - The parser drops an invalid field instead of rejecting the marker. An address problem must not hide a release result.
- **setup-production.yml:** the setup marker carries `databaseId` (the ID the workflow already knows) and, on the run that deploys, `apiUrl` and `webUrl` read with `release-facts.mjs worker-url`.
- **release.yml:** when the deploy steps printed them, the release marker carries `apiUrl` and `webUrl` (the outputs `steps.api.outputs.url` and `steps.web.outputs.url` it already has), on success and on failure alike.

- [ ] **Step 1: Write failing tests:**
  - the marker round-trip with the three fields;
  - an invalid URL (`http://`, a path, a port) is dropped;
  - an invalid `databaseId` is dropped;
  - `workflows.test.mjs` checks both workflows pass the fields to the marker job through outputs and `env:`, never `${{ }}` inside `run:`.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run check`; expect PASS. Commit `feat: production markers carry the app's addresses`.

---

## Part B: the factory

### Task B1: Read tokens, marker fields and migration 069

**Files:**
- Create:
  - `src/storage/migrations/069-production-watch.ts`;
  - `src/storage/production-watch.ts` (the `ProductionWatchStore`);
  - `test/production-watch-store.test.ts`.
- Modify:
  - `src/storage/migrations/index.ts`;
  - `src/storage/tokens.ts` (token names `cloudflare_read`, `expo_read`; not in `sharedSecretNames`);
  - the Settings tokens card, with labels "Cloudflare read token" and "Expo read token" and a one-line hint naming the exact permissions;
  - `src/releases/production-marker.ts` and its parity test with the template script;
  - `src/server/production-watch.ts` (store the addresses and the database ID from markers);
  - `src/storage/app-production.ts`;
  - `docs/api.md`.

**Interfaces:**
- **Migration 069:**
  - `app_production` gains `api_url TEXT`, `web_url TEXT` and `database_id TEXT`.
  - New table `production_uptime`: `repository_id`, `target` ('api'|'web'), `failures INTEGER`, `down_since INTEGER NULL`, `announced_down INTEGER`, `checked_at INTEGER`, primary key `(repository_id, target)`.
  - New table `production_error_kinds`: `repository_id`, `stage` ('staging'|'production'), `fingerprint`, `sample TEXT` (≤200), `first_seen`, `last_seen`, `count`, `announced INTEGER`, primary key `(repository_id, stage, fingerprint)`.
  - New table `production_watch_cursor`: `repository_id`, `stage`, `read_to INTEGER`, primary key `(repository_id, stage)`.
  - New table `usage_warnings`: `metric`, `period TEXT` (e.g. `2026-12-18`, `2026-12`, `storage-70`), `level INTEGER`, `warned_at`, primary key `(metric, period, level)`.
  - The migration is safe to run twice.
- **`AppProductionStore`:**
  - `setAddresses(repositoryId, {apiUrl?, webUrl?, databaseId?}, at)` only fills given fields.
  - `production(repo)` returns them.
  - The watcher calls `setAddresses` whenever a trusted setup or release marker carries them, whatever the result.
- **`ProductionWatchStore`:**
  - `uptime(repo, target)`, `recordCheck(repo, target, ok, at): {wentDown: boolean, cameUp: boolean, downFor?: number}`. `wentDown` is true only on the second failure in a row, when not already announced. `cameUp` is true only on the first success after an announced down.
  - `cursor(repo, stage)`, `setCursor(repo, stage, to)`.
  - `recordKinds(repo, stage, kinds: {fingerprint, sample, count}[], at): {fingerprint, sample, count}[]` returns only the fingerprints new for that repo and stage.
  - `markAnnounced(repo, stage, fingerprints)`.
  - `newStagingKindSince(repo, since): boolean`.
  - `warned(metric, period, level): boolean`, `recordWarning(metric, period, level, at)`.

- [ ] **Step 1: Write failing tests:**
  - every store method, including restart-safe down/up (recreate the store between calls);
  - the second failure flips `wentDown` and the third does not;
  - one success after an announced down gives `cameUp` with `downFor`;
  - `recordKinds` is idempotent;
  - the migration runs twice;
  - marker parsing of the new fields (valid, invalid dropped) with the parity test against the template script;
  - read tokens are absent from the shared secrets list and from `copySharedSecrets`.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`, lint, typecheck; expect PASS. Commit `feat: storage and read tokens for watching production`.

### Task B2: Uptime

**Files:**
- Create: `src/server/production-uptime.ts`, `test/production-uptime.test.ts`.
- Modify:
  - `src/server/release-round.ts`: run it in its own `try` each minute, after the production watcher;
  - `src/slack/messages.ts`;
  - `docs/notifications.md`.

**Interfaces:**
- Produces: `checkUptime(deps: {production: AppProductionStore, watch: ProductionWatchStore, fetcher: typeof fetch, now: () => number, announce: (repository, text: SlackMessage) => Promise<void>}): Promise<void>`.
  - It covers every app repository whose production setup is `done` and whose `api_url` is known, plus `web_url` when present.
  - API check: `GET <api_url>/health`. It passes only on status 200 with a JSON body `{ok: true}`.
  - Web check: `GET <web_url>/`. It passes on status 200.
  - Each check has a 10-second `AbortSignal.timeout`. Redirects are not followed (`redirect: "manual"`), and a redirect counts as a failure.
- Messages:
  - Down: "**<app> production is down.** <target words> has not answered for 2 minutes: <reason>." Target words: "The API" or "The web app". The reason is "status 503", "timed out" or "could not connect".
  - Up: "**<app> production is back.** <target words> answers again after <N> minutes."
  - Both go to the owner's DM, like other production messages.
- A Slack post that fails leaves the state unannounced, so the next minute tries again. The pattern is post first, then record, as in the 3a watcher.

- [ ] **Step 1: Write failing tests with a fake fetcher:**
  - healthy produces no messages;
  - one failure produces no message;
  - two failures produce one "down";
  - a third failure produces nothing more;
  - recovery produces one "back" with minutes;
  - a restart between the down and the up still gives "back";
  - a body `{ok:false}` with 200 is a failure;
  - a redirect is a failure;
  - setup not done is skipped;
  - no `api_url` is skipped;
  - one app's fetch throwing does not stop another app;
  - a refused Slack post is retried next round.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`, lint, typecheck; expect PASS. Commit `feat: tell Slack when an app's production goes down or comes back`.

### Task B3: New kinds of error

**Files:**
- Create:
  - `src/releases/cloudflare-read.ts` (the Cloudflare read client: accounts, telemetry query, GraphQL), `test/cloudflare-read.test.ts`;
  - `src/server/production-errors.ts`, `test/production-errors.test.ts`.
- Modify:
  - `src/server/release-round.ts`: run it every 15 minutes, using the stored cursor and not wall-clock luck;
  - `src/releases/production-proposal.ts` (the staging rule);
  - `src/slack/messages.ts`;
  - `docs/notifications.md`.

**Interfaces:**
- **`cloudflareRead({token, fetcher})`:**
  - `account(): Promise<string>`: `GET /client/v4/accounts`, exactly one account, otherwise it throws `CloudflareReadError("The Cloudflare read token must cover exactly one account.")`.
  - `errors(account, {scripts: string[], from: number, to: number}): Promise<{script: string, message: string, count: number}[]>`: one telemetry query with `view: "calculations"`, `count` grouped by `$metadata.service` and `$metadata.message`.
    - It filters on the scripts, with the `in` operation and a comma-separated value.
    - It keeps events that are errors: `$metadata.level` `eq` `error`, or the Worker outcome is an exception. Look up the exact keys with Context7 and the telemetry `keys` endpoint docs. Where they cannot be confirmed, keep both filters in an OR group and put the keys on the Unproven list.
  - `graphql(query, variables)`: used by B4.
  - Responses are parsed with Zod. Any other shape throws `CloudflareReadError("Cloudflare's answer was not understood.")`. A 429 throws `CloudflareReadError` carrying `retryAfter` seconds. The token never appears in an error.
- **Fingerprint:** `fingerprint(script, message) = script + ":" + message`, with UUIDs, then hex runs of 8 or more, then digit runs, replaced by `#`, then cut to 200.
- **`checkErrors(deps)`:**
  - For each app repository with production set up, read from the cursor (or the setup time on first run, at most 24 hours back) to `now - 2 minutes`. The 2 minutes are for Cloudflare's ingestion lag.
  - Production scripts: `<slug>-api-production` and `<slug>-web-production`. Staging scripts: `<slug>-api-staging` and `<slug>-web-staging`.
  - The cursor advances only after the kinds are recorded and, for production, the Slack post succeeded.
  - Message: "**New errors in <app> production.**", then up to 5 lines "`<sample>` — <count> times (API|web)", then "and N more kinds." The sample has phone reports' `{"kind":"phone-error",…}` unwrapped to "Phone: <message>".
- **Proposal rule:** `proposeReleases` skips a repository when `watch.newStagingKindSince(repo, now - 60 min)` is true. There is no message; the proposal waits, as for any other quiet-rule failure.
- **Missing or failing token:** no `cloudflare_read` token means the step is skipped. A `CloudflareReadError` is logged once per cause per hour with `cause()`, and the round carries on.

- [ ] **Step 1: Write failing tests:**
  - **Client:** request shape; the `in` value as a comma string; Zod rejects unknown shapes; 429 carries `retryAfter`; the account count must be 1; the token is never in an error message.
  - **Fingerprints:** `user 123 not found` and `user 456 not found` are one kind; a UUID and a hex id are normalised.
  - **Watcher:**
    - a first run reads from setup;
    - a new production kind gives one message with counts;
    - the same kind next time gives nothing;
    - 7 new kinds give 5 lines and "and 2 more kinds.";
    - staging kinds are recorded but not posted;
    - the cursor does not advance when Slack refuses;
    - a phone-error sample is unwrapped;
    - Slack text is escaped and cut;
    - no token means skipped.
  - **Proposal:** a staging kind first seen 30 minutes ago blocks; one seen 90 minutes ago does not.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`, lint, typecheck; expect PASS. Commit `feat: tell Slack about new kinds of production error`.

### Task B4: The daily usage check

**Files:**
- Create:
  - `src/releases/free-limits.ts` (the limits and the price table);
  - `src/releases/expo-read.ts`, `test/expo-read.test.ts`;
  - `src/server/usage-check.ts`, `test/usage-check.test.ts`.
- Modify:
  - `src/server/release-round.ts`: run it once per UTC day, at the first round after 01:00 UTC so that yesterday's analytics are complete;
  - `src/slack/messages.ts`;
  - `docs/notifications.md`.

**Interfaces:**
- **`freeLimits`:** a constant list of `{metric, words, limit, period: "day"|"month"|"now", atLimit: string, upgrade: string, bills: boolean, checked: "2026-12-18", link}`.
  - `workers_requests`: 100,000/day. At the limit, requests fail with error 1027 until 00:00 UTC. Upgrade: Workers Paid, $5 a month.
  - `d1_rows_read`: 5,000,000/day. `d1_rows_written`: 100,000/day. `d1_storage`: 5 GB. At the limit, queries fail until 00:00 UTC; when storage is full, writes fail. Upgrade: Workers Paid.
  - `r2_storage`: 10 GB-month. `r2_class_a`: 1,000,000/month. `r2_class_b`: 10,000,000/month. All `bills: true`; give R2's per-unit prices.
  - `resend_daily`: 100/day. `resend_monthly`: 3,000/month. Past the limit, sending is refused. Upgrade: Resend Pro.
  - `expo_updates_mau`: 1,000/month. Past the limit, updates stop. Upgrade: Expo Starter.
  - `expo_builds`: as Expo's free plan states.
  - The implementer confirms every number and price with Context7 or the official pricing page, sets `checked`, and lists any that could not be confirmed in the report.
- **`expoRead({token, fetcher})`:** `usage(): Promise<{updatesMau?: number, builds?: number}>` from `https://api.expo.dev/graphql`.
  - The query follows what `eas account:usage` asks for. Look it up in the eas-cli source.
  - Every field is optional. An unknown shape gives `{}` and an `ExpoReadError`. It never throws past the caller.
- **`checkUsage(deps)`:**
  - One GraphQL query to Cloudflare for yesterday:
    - `workersInvocationsAdaptive` sum of requests by `scriptName`;
    - `d1AnalyticsAdaptiveGroups` sum of `rowsRead` and `rowsWritten` by `databaseId`;
    - `d1StorageAdaptiveGroups` max of `databaseSizeBytes`;
    - `r2StorageAdaptiveGroups` max of `payloadSize`;
    - `r2OperationsAdaptiveGroups` sum of requests by `actionType` and `bucketName`, month to date, mapped to Class A or B by a fixed list (`DeleteObject` free).
  - Resend from the newest `resend-quota` line per app over the last 7 days, through the telemetry query.
  - Expo from `expoRead`.
  - For each metric: `percent = used / limit`. The levels are 70 and 90, plus 50 when `bills` is true. Warn at the highest level reached that is not yet `warned` for the period.
  - Name the top 3 apps: map `scriptName` and `bucketName` by the template's naming, and `databaseId` by the stored `database_id`. Anything else is "other".
- **Message (one per day, all metrics that warn):** "**<metric words> is at <N>% of the free limit** (<used> of <limit> <period words>). Most of it: <app> <share>%, … At the limit: <atLimit>. Upgrade: <upgrade> (prices checked <checked>, <link>)."
  - For R2 it starts with "R2 charges past its free amount, so this one can cost money."
  - It ends with "Nothing has been changed. Tell me if you want to upgrade." The message has no buttons.
- A metric that cannot be read is listed at the end as "Could not read: <words>." once per day, and never blocks the others.

- [ ] **Step 1: Write failing tests:**
  - percent and levels: 69% nothing, 70% once, 75% nothing more, 90% once more;
  - R2 at 55% warns with the bills line;
  - after a restart the same period does not warn again;
  - next day or month warns again;
  - the top apps mapping, including "other";
  - Resend from a log line, with `null` fields ignored;
  - Expo shape unknown gives "Could not read: Expo usage";
  - the once-per-day gate across restarts;
  - no Cloudflare read token means Cloudflare metrics are listed as "Could not read" only when there is a production app at all, else nothing is posted;
  - the GraphQL request has the right dates (yesterday UTC; month start).
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`, lint, typecheck; expect PASS. Commit `feat: warn before an app reaches a free limit`.

### Task B5: Checklist, playbook and docs

**Files:**
- Modify:
  - `src/releases/app-checklist.ts`, adding three items:
    - "Production is being watched": the API address is known and the last uptime check passed;
    - "The Cloudflare read token works": `account()` succeeds;
    - "The Expo read token works": a usage read gives at least one number.
  - `test/app-checklist.test.ts`;
  - `playbook/app.md`: the `/errors` route and error reporting stay in place; `console.error` is for real errors only, because each new message becomes a Slack message;
  - `docs/notifications.md`, `docs/deployment.md` (owner steps: making the two read tokens with exact permissions), `docs/architecture.md`, `docs/HANDOFF.md` (map row "Watching production"; Unproven list), `docs/progress.md`;
  - `templates/app/README.md`.
- **The Unproven list must name:**
  - the telemetry query keys for error level and exception outcome;
  - `GET /accounts` with an analytics-only token;
  - the Resend quota header value format;
  - Expo's GraphQL usage query and whether a viewer robot token may read it;
  - `ErrorUtils` and unhandled promise rejections on Hermes;
  - Workers Logs' free daily allowance.

- [ ] **Step 1:** Write failing checklist tests: each new item in each state, and the token value never requested.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement and update the pages in plain words.
- [ ] **Step 4:** Run `npm test`, lint, typecheck, build, and `npm run check` in `templates/app`; expect PASS. Commit `feat: checklist items and docs for watching production`.
