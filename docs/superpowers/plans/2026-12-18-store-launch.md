# First Store Launch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner types `launch <app>` in Slack. The factory then:
- prepares everything for the App Store;
- after a release, offers **Submit to Apple** with what will be sent;
- tells the owner when Apple takes the app for review, approves it or rejects it.

Later releases that need a new store build go to Apple's review without a second tap.

**Architecture:**
- **The template:**
  - It gains a store listing file that EAS Metadata reads (`store.config.json`) and a check that keeps the file valid.
  - The API Worker serves privacy and support pages.
  - Apple's reviewer can sign in with a fixed address and a code that exists only while a review is pending.
  - A new `store-review.yml` workflow pushes the listing, attaches the newest processed build, asks Apple for a review, and later reads the review state. It runs only on the factory's dispatch, with the App Store Connect key the repository already holds. Each run leaves one `store` marker on the release commit.
- **The factory:**
  - A `launch` Slack command starts a goal whose planner gets fixed launch rules.
  - The factory decides after each release whether to offer Submit or to submit by itself.
  - It starts the workflow and reads its markers.
  - While a review is pending, it starts a check about once an hour.

**Tech Stack:**
- **Factory:** Node 24, `node:sqlite`, Zod, Vitest, Biome, the Slack Web API, the GitHub REST API (with the publish token it already uses for workflows).
- **Template:** Hono on Workers, Better Auth `emailOTP` with `generateOTP`, EAS CLI `metadata:push`, and the App Store Connect API (ES256 JWT, signed with `node:crypto`) from a workflow script.

**Spec:** `docs/superpowers/specs/2026-12-17-production-setup-design.md`. This plan covers:
- section "3. First store launch";
- the last point of section "2. Release" (a store build goes to Apple's review, and Slack says submitted, approved or rejected);
- the constraints under "Who holds which credential".

It builds on 3a (PR #175) and 3b (PR #176).

## Rulings made in writing this plan (spec gaps and deviations)

- **Starting the launch goal.**
  - The spec says the lead proposes the launch "when the owner says the app is ready". Saying so is the Slack command `launch <app>`.
  - The command creates a goal with `storeLaunch` set. Its plan goes to the owner for approval like any goal's.
  - The lead does not guess readiness on its own.
  - Cost if wrong: the owner types one more word.
- **The launch plan is fixed in its shape.** The planner must include these five jobs, adapted to the app:
  1. Privacy and support pages.
  2. The store listing: name, subtitle, description, keywords, categories, age-rating answers, a draft of the App Privacy answers, and reviewer notes.
  3. Store screenshots.
  4. The reviewer account with sample data, only when the app has sign-in.
  5. Two security audits as two separate jobs. The second depends on the first and must not read the first one's notes, so it starts fresh.

  The planner may add jobs, never drop these. The plan check refuses a launch plan without them, matched by a fixed `launchPart` tag on each job.
- **EAS Metadata carries the listing.**
  - `apps/mobile/store.config.json` holds everything Apple shows: name (`title`), subtitle, description, keywords, categories, age-rating answers (`advisory`), screenshots and review notes.
  - `eas metadata:push` sends it.
  - It holds no contact details and no addresses. The workflow adds those at push time, in a temporary copy that is never committed.
- **Pages live on the API Worker** at `<api>/privacy` and `<api>/support`, for every app, with or without a web app.
  - The spec says "on the app's web address". One place for every app is simpler, and the workflow knows the API address.
  - Cost if wrong: two routes to move.
- **The owner's three answers, as the spec lists them:**
  - **Name and age rating:** the listing job proposes both. The **Submit to Apple** message shows them: the name, the rating the answers lead to, and every answer that raises it. The owner changes either by replying in that thread. The reply becomes a fix goal, and the offer comes again after its release.
  - **Price:** the factory sets only Free, and only when the app has no price yet. A paid price needs the owner's Paid Apps agreement, banking and tax details with Apple, so the message says: "Price: Free. For a paid app, set the price in App Store Connect before you tap."
  - **Submit:** the button.
- **Two owner steps the spec does not list**, both forced by Apple:
  - **App Privacy answers.** These cannot be set through any API. The first Submit offer links to App Store Connect and to the listing job's draft answers (`apps/mobile/store/app-privacy.md`), so the owner copies them once.
  - **App Review contact details:** first name, last name, phone, email. They are required by Apple and must not live in a repository. They become a new shared secret, `app_review_contact`, a JSON value, copied to repositories as `APP_REVIEW_CONTACT` like the other shared secrets.
- **The reviewer's sign-in.**
  - The fixed address is `app-review@example.com`. Its one-time code comes from the Worker secret `REVIEW_SIGN_IN_CODE`, and no mail is sent for it.
  - The workflow generates a new 6-digit code at every submit. It sets the code on the production Worker and in the listing's demo password. It deletes the code once a check sees the review end, whether approved, rejected or cancelled.
  - The factory never sees the code.
  - The reviewer account shows only sample data, which the launch job makes per app.
  - Without the secret, the address signs in like any other, by mail that nobody receives.
- **Who reads Apple's review state.** The repository's workflow does, with its own key. The factory starts `store-review.yml` with `action: check` about once an hour while a review is pending.
  - Spec rule kept: "Production credentials are used only by the repository's workflows". App Store Connect has no read-only key.
  - Cost: about one Actions minute an hour while a review is pending (reviews usually take 1–2 days).
  - The factory stops checking after 14 days and says so.
- **The rejection reason.**
  - Apple's API gives the state (`REJECTED`, `METADATA_REJECTED`) but not the reason.
  - The rejection message says: "Apple rejected v1.0.0. Apple's reason is in App Store Connect → <link>. Reply here with what to change and I'll set a goal."
  - This is a deviation from "with Apple's reason". It is recorded in the spec's Unproven/limits section by Task B4.
- **When to submit.** After every release that went well, the factory:
  - **offers Submit** when the app's launch goal is finished and the app has no approved submission yet, or its latest submission was rejected, cancelled or failed;
  - **submits by itself** when the app has an approved submission and the release made a new store build (`kind: build`). The Release tap was the consent.
  - **does nothing** otherwise. An update release needs no review.
- **Which build.**
  - The workflow picks the newest build of the store app that Apple has processed (`processingState VALID`).
  - When the submit is automatic, the build must have been uploaded after the release was tapped. The factory passes that time as `after`.
  - With no such build yet, the marker says `waiting_for_build`, and the factory tries again an hour later, up to 6 times, then says it gave up.
  - The App Store version is the build's own version string, so the two can never differ.
- **Release time:** `automaticRelease: true`. An approved version goes live at once, as the spec wants: the Submit tap was the decision.
- **State lives in a new migration 070.** 069 has shipped.

## Global Constraints

- "Production credentials are used only by the repository's workflows, never by an agent or by the factory's own process." The factory holds no Apple key and never calls App Store Connect.
- "Secret values never appear in Slack, logs or pull requests." This covers the reviewer code, the review contact and the App Store Connect key. In the workflow each is masked (`::add-mask::`) before use and written only to files under `$RUNNER_TEMP` that the step removes.
- "Nothing paid is created or switched on by the factory without a separate tap by the owner." Price is set to Free only, never to a paid tier.
- Every first submission waits for the owner's **Submit to Apple** tap. A later automatic submission happens only after the owner's Release tap for that build.
- `store.config.json` and everything committed hold no personal details: no names, phone numbers or emails except `app-review@example.com`.
- Slack text from the repository (listing name, age-rating answers) is untrusted. It goes through the existing plain-text escaping and is cut at 120 characters per value.
- Factory code:
  - SQL only in `src/storage`;
  - loop-loaded code is type-strip safe (`.ts` imports, no enums);
  - Zod on every API response, file read and row;
  - plain-words comments.
- The repository is public. Conventional Commits, with no tool names or attribution lines.
- The template pins exact versions. `npm run check` passes in `templates/app`.

## Review Focus

- **Two taps or two rounds at once.** A Submit tap while a submission for the app is in flight, a double tap, or a restart during `submitting`. Only one workflow run starts. The second tap gets "already being sent". A restart picks the marker up from the stored comment baseline.
- **Brute force on the reviewer code.** The code works only while a review is pending, and is deleted when the review ends. Better Auth's attempt limit still applies to that address, and a test shows a wrong code is refused.
- **A store marker that never comes** (the run was cancelled or failed before the marker job). After 2 hours with no marker, the submission is marked failed, Slack says so, and the next release offers Submit again. It never stays "submitting" forever.
- **An app released before its launch goal finished.** No Submit offer, no automatic submission. Apps that never ran `launch` are never sent to Apple.
- **The owner replies to an approved or "submitted" message.** It is answered with "nothing to answer". Only a rejected message or a Submit offer turns a reply into a goal.

---

## Part A: the template (`templates/app/`)

### Task A1: Privacy and support pages, and the reviewer's sign-in

**Files:**
- Create: `apps/api/src/features/pages/pages.route.ts`, `pages.route.test.ts`, `privacy.ts`, `support.ts`.
- Modify:
  - `apps/api/src/index.ts`: mount the routes;
  - `apps/api/src/auth/auth.ts` and `auth.test.ts`;
  - `apps/api/src/env.d.ts`: `REVIEW_SIGN_IN_CODE?`, `SUPPORT_EMAIL?`;
  - `README.md`.

**Interfaces:**
- Produces:
  - `GET /privacy` and `GET /support` return 200 `text/html; charset=utf-8`, with a `Cache-Control: public, max-age=300` header.
  - The page text is exported from `privacy.ts` (`privacyPage: string`) and `support.ts` (`supportPage(email: string | undefined): string`). These are what the launch job edits.
  - The support page shows `SUPPORT_EMAIL`, escaped, when it is set, and otherwise "Write to us through the app's settings".
- Produces: the exported constant `reviewerEmail = "app-review@example.com"`, and `AuthOptions.reviewCode?: string`.
  - When the address matches `reviewerEmail` (case-insensitive) and `reviewCode` matches `/^\d{6}$/`, `generateOTP` returns that code and `sendVerificationOTP` sends nothing.
  - Any other address behaves as before.

- [ ] **Step 1: Write failing tests.**
  - `pages.route.test.ts`:
    - both pages give 200 and HTML;
    - the support page with `SUPPORT_EMAIL="a&b@x.y"` contains `a&amp;b@x.y`;
    - without the variable it contains the fallback sentence.
  - `auth.test.ts`, with a fake mailer:
    - the reviewer address with `reviewCode:"123456"` sends no mail, and signing in with `123456` works;
    - a wrong code is refused;
    - with no `reviewCode` the reviewer address gets mail like anyone;
    - `reviewCode:"12ab"` is ignored.
- [ ] **Step 2:** `npm run check` in `templates/app`; the new tests FAIL.
- [ ] **Step 3:** Implement. Comment the reviewer branch: the code exists only during a review and the account has only sample data.
- [ ] **Step 4:** `npm run check`; PASS. Commit `feat: privacy and support pages and a sign-in for Apple's reviewer`.

### Task A2: The store listing file and its check

**Files:**
- Create:
  - `apps/mobile/store.config.json`: a starting listing;
  - `apps/mobile/store/app-privacy.md`: a draft of the App Privacy answers;
  - `apps/mobile/store/screenshots/.gitkeep`;
  - `scripts/store-check.mjs`, `scripts/store-check.test.mjs`.
- Modify:
  - `apps/mobile/eas.json`: add `"metadataPath": "./store.config.json"` to `submit.production.ios`;
  - `package.json`: add `node scripts/store-check.mjs` to `check`;
  - `README.md`.

**Interfaces:**
- Produces: `store.config.json` with `{"configVersion": 0, "apple": {...}}`.
  - `apple.info["en-US"]` has `title`, `subtitle`, `description`, `keywords`, `releaseNotes?` and `screenshots: {"APP_IPHONE_67": [...]}`.
  - `apple` also has `categories`, `advisory`, `release: {"automaticRelease": true}` and `review: {"demoRequired": boolean, "notes": string}`.
  - The starting file has the template's name and every `advisory` answer at its lowest value (`NONE` or `false`).
- Produces: `scripts/store-check.mjs` exports `checkStore(config, readImageSize) → string[]`, a list of problems in plain words, empty when fine. Run as a script, it exits 1 and prints them. It checks:
  - `title` and `subtitle` are 30 characters or fewer;
  - `keywords` joined with commas are 100 characters or fewer;
  - `description` is 4,000 characters or fewer;
  - there are 0 screenshots (allowed before the launch goal) or 3 to 10;
  - each screenshot file exists and is exactly 1290×2796 PNG, read from the IHDR bytes with no library;
  - `review` has no `firstName`, `lastName`, `phone`, `email`, `demoUsername` or `demoPassword`;
  - `info` has no `privacyPolicyUrl` or `supportUrl`;
  - no string anywhere contains an `@`, except `app-review@example.com`.

- [ ] **Step 1: Write failing tests** in `store-check.test.mjs`:
  - the template's own file passes;
  - a 31-character title fails;
  - 101 characters of keywords fail;
  - 2 screenshots fail;
  - a 1290×2795 PNG fails;
  - a `review.phone` fails;
  - a `supportUrl` fails;
  - `"me@mail.com"` in the description fails.
- [ ] **Step 2:** `npm run check`; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm run check`; PASS. Commit `feat: a store listing file and a check that keeps it valid`.

### Task A3: The store review workflow

**Files:**
- Create:
  - `.github/workflows/store-review.yml`;
  - `scripts/store-submit.mjs`, `scripts/store-submit.test.mjs`.
- Modify:
  - `scripts/production-marker.mjs` and its test: the `store` step;
  - `scripts/workflows.test.mjs`;
  - `README.md`.

**Interfaces:**
- Consumes:
  - from A1, `REVIEW_SIGN_IN_CODE`, `SUPPORT_EMAIL` and `reviewerEmail`;
  - from A2, `store.config.json`;
  - the existing secrets `APP_STORE_CONNECT_KEY`, `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER`, `EXPO_TOKEN` and `CLOUDFLARE_API_TOKEN`;
  - the new secret `APP_REVIEW_CONTACT`, JSON `{firstName,lastName,phone,email}`.
- Produces: `store-review.yml`, triggered only by `workflow_dispatch`.
  - Inputs:
    - `action`: `submit` or `check`;
    - `sha`: a 40-hex release commit;
    - `api_url`: the production API address, which must match `^https://[a-z0-9.-]{1,200}$`;
    - `after`: an ISO time or empty;
    - `version`: `x.y.z` or empty, for `check`.
  - Concurrency group `production`, with `cancel-in-progress: false`. This is the group the release and restore workflows already use, so a submit never overlaps a release.
- Produces: the marker gets a `store` step, with:
  - `state`: one of `waiting_for_build`, `submitted`, `in_review`, `approved`, `rejected`, `cancelled`;
  - `version`;
  - `ok: false` with a `reason` when the run failed;
  - `appId`: digits, kept for the App Store Connect link.

  It is posted on `sha` the same way `release.yml` posts its marker: a separate marker job with `if: always()`.
- Produces: `scripts/store-submit.mjs`, with pure functions that take `fetch` and are tested with a fake:
  - `appStoreToken({keyId, issuerId, privateKeyPem, now}) → string`: an ES256 JWT with `aud: "appstoreconnect-v1"` that expires 15 minutes after `now`;
  - `findApp(api, bundleId) → {id}`;
  - `newestBuild(api, appId, after) → {id, version} | null`, using `GET /v1/builds?filter[app]=…&filter[processingState]=VALID&sort=-uploadedDate&include=preReleaseVersion`;
  - `ensureVersion(api, appId, versionString) → {id, state}`: creates the App Store version when it is missing; an existing one in an editable state is reused;
  - `attachBuild`;
  - `ensureFreePrice(api, appId)`: only when the app has no price schedule;
  - `submitForReview(api, appId, versionId)`: creates a `reviewSubmissions` record with the version as its item, then PATCHes `submitted: true`;
  - `reviewState(api, appId, versionString) → "in_review" | "approved" | "rejected" | "cancelled"`. It maps:
    - `WAITING_FOR_REVIEW` and `IN_REVIEW` to `in_review`;
    - `PENDING_DEVELOPER_RELEASE`, `PROCESSING_FOR_APP_STORE` and `READY_FOR_SALE` to `approved`;
    - `REJECTED` and `METADATA_REJECTED` to `rejected`;
    - `DEVELOPER_REJECTED` to `cancelled`;
    - anything else to `in_review`.

**The submit run, in order:**
1. Validate the inputs and check out `sha`.
2. Run `node scripts/store-submit.mjs build`. With no build, write `state=waiting_for_build` and stop with success.
3. Run `ensureVersion` with the build's version.
4. Generate a code with `openssl rand`, as 6 digits. Mask it. Put it on the production API Worker with `wrangler secret put REVIEW_SIGN_IN_CODE`. Also put `SUPPORT_EMAIL` from the contact.
5. Write a temporary copy of `store.config.json` under `$RUNNER_TEMP`. Add to it:
   - `privacyPolicyUrl: <api>/privacy` and `supportUrl: <api>/support`;
   - the contact fields;
   - `demoUsername: app-review@example.com` and `demoPassword: <code>`, only when `review.demoRequired`.

   Run `eas metadata:push` against it, then remove it.
6. Run `attachBuild`, then `ensureFreePrice`, then `submitForReview`.
7. Write `state=submitted`.

**The check run:**
- Run `reviewState`.
- When the state is `approved`, `rejected` or `cancelled`, also run `wrangler secret delete REVIEW_SIGN_IN_CODE`. A missing secret is not an error.
- Write the state.

- [ ] **Step 1: Write failing tests.**
  - `store-submit.test.mjs`:
    - the JWT header is `{alg:"ES256",kid,typ:"JWT"}`, the payload is `{iss,iat,exp:iat+900,aud:"appstoreconnect-v1"}`, and the signature verifies with the public key, using a generated P-256 key;
    - `newestBuild` with `after` skips older builds and returns `null` when none is left;
    - `ensureVersion` reuses an existing `PREPARE_FOR_SUBMISSION` version and creates a missing one;
    - `ensureFreePrice` does nothing when a schedule exists;
    - every `reviewState` mapping above;
    - a 401 answer throws an error whose message has no token in it.
  - `production-marker.test.mjs`:
    - a `store` marker round-trips;
    - an unknown `state` is refused;
    - `appId` must be digits.
  - `workflows.test.mjs`:
    - `store-review.yml` has only `workflow_dispatch`, the concurrency group `production`, `cancel-in-progress: false`, an `::add-mask::` before every use of the code or the contact, and `rm -f` of the temporary config in the same step;
    - no `echo` of a secret.
- [ ] **Step 2:** `npm run check`; FAIL.
- [ ] **Step 3:** Implement. Network calls go through one `api(path, init)` with a 30-second timeout and Zod-parsed answers.
- [ ] **Step 4:** `npm run check`; PASS. Commit `feat: a workflow that sends the app to Apple's review and reads the result`.

## Part B: the factory

### Task B1: Migration 070, the submission store, the contact secret and the store marker

**Files:**
- Create:
  - `src/storage/migrations/070-store-launch.ts`;
  - `src/storage/store-submissions.ts`;
  - `test/store-submissions.test.ts`.
- Modify:
  - `src/storage/migrations/index.ts`;
  - `src/storage/tokens.ts`: `app_review_contact` joins `sharedSecretNames`, `actionsSecretNames` (`APP_REVIEW_CONTACT`) and the labels ("App Review contact");
  - `src/storage/goals.ts`: `storeLaunch` on create and read;
  - `src/releases/production-marker.ts` and its test (the copy of A3's parser).

**Interfaces:**
- Migration 070, safe to run twice:
  - It adds `goals.store_launch INTEGER NOT NULL DEFAULT 0`.
  - It creates `app_store_submissions`:
    - `id TEXT PK`, `repository_id`, `release_id`, `sha`;
    - `mode`: `offered` or `auto`;
    - `state`: `offered`, `submitting`, `waiting_for_build`, `in_review`, `approved`, `rejected`, `cancelled`, `failed` or `declined`;
    - `version TEXT NULL`, `app_id TEXT NULL`, `after_time TEXT NULL`, `comment_after INTEGER NOT NULL DEFAULT 0`;
    - `dispatched_at`, `next_check_at`, `tries INTEGER NOT NULL DEFAULT 0`, `reason`, `created_at`, `updated_at`;
    - plus a unique index allowing one row per repository in `offered`, `submitting`, `waiting_for_build` or `in_review`.
  - It rebuilds the `stored_tokens` CHECK to allow `app_review_contact`, the way 069 did.
- Produces: `StoreSubmissionStore`:
  - `offer(repositoryId, releaseId, sha, at) → StoreSubmission | null`: null when one is already open;
  - `startAuto(repositoryId, releaseId, sha, after, at) → StoreSubmission | null`;
  - `tap(id, at, commentAfter) → boolean`: only from `offered`;
  - `decline(id)`;
  - `record(id, marker, at)`;
  - `due(now) → StoreSubmission[]`;
  - `latest(repositoryId) → StoreSubmission | null`;
  - `everApproved(repositoryId) → boolean`;
  - `get(id)`.
- Produces: `ProductionMarker`'s `step` gains `"store"`, with `state` and `appId` parsed leniently, as A3 defines them.

- [ ] **Step 1: Write failing tests.**
  - Migrating twice works.
  - A second `offer` while one is open returns null.
  - `tap` twice: the second is false.
  - `record` moves each state, and `due` returns:
    - `submitting` rows dispatched more than 2 hours ago;
    - `waiting_for_build` and `in_review` rows whose `next_check_at` has passed.
  - The token store accepts `app_review_contact`.
  - The marker test feeds the template's `store` output, as the existing equality test does.
- [ ] **Step 2:** `npx vitest run test/store-submissions.test.ts test/production-marker.test.ts`; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** The same command PASSES, then `npm test` and `npm run typecheck`. Commit `feat: store submissions, the review contact secret and the store marker`.

### Task B2: The launch goal

**Files:**
- Modify:
  - `src/slack/handle.ts`: the `launch` command and the help text;
  - `src/goals/plan.ts`: the launch rules and the plan check;
  - `src/storage/goals.ts`.
- Create: `src/goals/store-launch.ts`, `test/store-launch.test.ts`.

**Interfaces:**
- Produces: `launch <repository>`, which matches repositories as `product <repository>:` does.
  - It refuses a repository that is not from the app template: "Only apps made from the app template can go to the App Store."
  - It refuses while another `storeLaunch` goal for the repository is not finished.
  - Otherwise it creates the goal with `{title: "First App Store launch", storeLaunch: true, product: false}` and replies "Planning the App Store launch of <name>. I'll send you the plan to approve."
- Produces: `storeLaunchRules: string` in `store-launch.ts`, added to the planner prompt when `goal.storeLaunch`. It names the five jobs of the ruling. It says that each job carries `"launchPart"` set to one of `pages`, `listing`, `screenshots`, `reviewer`, `audit-1` or `audit-2`. It names the files: `privacy.ts`, `support.ts`, `store.config.json`, `store/app-privacy.md`, `store/screenshots/en-US/*.png` at 1290×2796. It says the screenshots are taken from the app with sample data at 430×932 points and a scale of 3. It forbids personal details, and it tells the audit jobs to fix what they can and list the rest in their notes.
- Produces: `plannedJob` gains an optional `launchPart` (that enum).
  - `storeLaunchProblem(plan) → string | null` requires `pages`, `listing`, `screenshots`, `audit-1` and `audit-2`, each once, with `audit-2` depending on `audit-1`.
  - `reviewer` is allowed, not required.
  - A plan of a goal without `storeLaunch` that carries any `launchPart` is refused.

- [ ] **Step 1: Write failing tests.**
  - `launch focus-forest` creates the goal and replies.
  - An unknown name lists the repositories.
  - A non-template repository is refused.
  - A second launch while one is open is refused.
  - `storeLaunchProblem` cases:
    - missing `audit-2`;
    - `audit-2` that does not depend on `audit-1`;
    - a duplicate `pages`;
    - all present (null).
  - The planner prompt of a `storeLaunch` goal contains `storeLaunchRules`.
- [ ] **Step 2:** `npx vitest run test/store-launch.test.ts test/slack-handle.test.ts`; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** PASS, then `npm test`. Commit `feat: a launch command that plans an app's first App Store launch`.

### Task B3: After a release: offer Submit, or submit by itself

**Files:**
- Create: `src/releases/store-listing.ts`, `src/server/store-submit.ts`, `test/store-submit.test.ts`.
- Modify:
  - `src/server/production-watch.ts`: call `afterRelease` when a release finishes;
  - `src/slack/handle.ts`: the `submit_to_apple` and `not_now_apple` actions, and replies to the offer;
  - `src/slack/messages.ts`: `storeOfferMessage`;
  - `src/server/slack-chat.ts`;
  - `src/storage/slack.ts`: if the `store` kind needs a row.

**Interfaces:**
- Consumes: `StoreSubmissionStore` (B1), `AppProductionStore.production(repositoryId).apiUrl`, and the existing `dispatch` and GitHub contents reading.
- Produces: `readStoreListing(github, repo, sha) → {name, rating, raisedBy: string[], screenshots: number} | null`.
  - It reads `apps/mobile/store.config.json` at `sha` with Zod.
  - `rating` is worked out from `advisory` by a small table in code; it is labelled "about" in the message, because Apple decides.
  - It returns null when the file is missing or invalid.
- Produces: `afterRelease(deps, release)`:
  - It skips releases that did not go well.
  - The launch goal is "finished" when the repository has a `storeLaunch` goal whose progress is `done` and whose finish time is before the release's `proposedAt`.
  - It applies the ruling's three cases.
  - **Offer:** `offer()`, then post `storeOfferMessage`. The message shows:
    - the version;
    - "Name", "Age rating (about)" and the answers that raise it;
    - "Price: Free…";
    - the screenshot count;
    - on the first offer only, the App Privacy step with links;
    - the buttons **Submit to Apple** and **Not now**.
  - **Auto:** `startAuto()`, then dispatch `store-review.yml` with `{action:"submit", sha, api_url, after: release.tappedAt}`, then post "Sent v1.2.0's new build to Apple's review. I'll tell you when Apple decides."
  - With no `apiUrl`, or with no listing, it offers nothing and posts one notice saying which is missing.
- Produces: the Slack actions.
  - **Submit to Apple** runs `tap` with the newest comment id as the baseline, then dispatch with `after: ""`, and replies "Sending to Apple. I'll tell you when it's in review."
    - If the dispatch fails, it untaps and replies with the existing `notStarted` wording.
    - It refuses while a production step is running for the app (`stepRunning`).
  - **Not now** runs `decline`.
  - A thread reply to an offer creates a goal `{title: "Store listing: <first line>", description: words, repositoryId}` and replies "I've set a goal to change that. I'll offer Submit again after its release."

- [ ] **Step 1: Write failing tests**, with fake GitHub, Slack and dispatch:
  - a release before the launch goal finished does nothing;
  - the first good release after the launch goal offers, and the message has the name, the rating, Free and the App Privacy step;
  - after an approval, a `build` release dispatches `submit` with `after` set to its tap time;
  - an `update` release does nothing;
  - after a rejection, any good release offers again;
  - a double tap dispatches once;
  - a failed dispatch leaves the offer tappable;
  - a reply to the offer creates a goal;
  - a listing name containing `<b>` is escaped.
- [ ] **Step 2:** `npx vitest run test/store-submit.test.ts`; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** PASS, then `npm test`. Commit `feat: offer Submit to Apple after a release, or submit a new build by itself`.

### Task B4: Following the review

**Files:**
- Create: `src/server/store-review.ts`, `test/store-review.test.ts`.
- Modify:
  - `src/server/release-round.ts`: run `followStoreReviews` as a background step named `store`, like `errors` and `usage`;
  - `src/slack/messages.ts`;
  - `src/slack/handle.ts`: replies to a rejection.

**Interfaces:**
- Consumes: `StoreSubmissionStore.due/record`, `latestProductionMarker(comments, "store")` after `comment_after`, and dispatch.
- Produces: `followStoreReviews(deps)`, run each round. For each open submission, it reads the newest `store` marker after its baseline.
  - **Submitted:** post "Apple has v1.0.0 for review. This usually takes a day or two." Set `next_check_at` to now plus 60 minutes.
  - **In review:** nothing new is posted. Set `next_check_at` to now plus 60 minutes. After 14 days from the submit: post "Still in Apple's review after 14 days. I've stopped checking; look in App Store Connect → <link>", and set the state to `failed`.
  - **Waiting for a build:** `tries + 1`, and the same dispatch again in 60 minutes. At 6 tries, post "Apple has not finished processing the build after 6 hours…" and set the state to `failed`.
  - **Approved:** post "Apple approved v1.0.0. It is going live on the App Store now."
  - **Rejected:** post "Apple rejected v1.0.0. Apple's reason is in App Store Connect → <link>. Reply here with what to change and I'll set a goal." The thread replies create a goal like B3's.
  - **Cancelled:** post "v1.0.0 was taken out of Apple's review in App Store Connect."
  - **`ok: false`:** post "Sending to Apple failed: <reason>", then `failed`.
  - **Due without a marker:** a `submitting` row 2 hours after its dispatch becomes `failed` with "The run stopped before it reported." For the others, dispatch `check` with the stored version, or `submit` again for `waiting_for_build`, and move the baseline to the newest comment id first.
  - The link is `https://appstoreconnect.apple.com/apps/<appId>/distribution`. Without an `appId`, it is `https://appstoreconnect.apple.com/apps`.
  - Each message is posted before its state is recorded, as uptime does. A never-sent refusal is logged and the state is recorded anyway, so a broken message cannot repeat forever.

- [ ] **Step 1: Write failing tests**, with a fake clock:
  - each marker state posts its text once and sets the next check;
  - a restart with the same stored state posts nothing again;
  - a missing marker after 2 hours means failed;
  - 6 waits for a build mean failed;
  - 14 days in review means it stops;
  - a check dispatch carries the stored version;
  - a reply to a rejection creates a goal;
  - a reply to an approval says there is nothing to answer;
  - the round skips everything without the publish token.
- [ ] **Step 2:** `npx vitest run test/store-review.test.ts`; FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** PASS, then `npm test`, `npm run typecheck` and `npm run lint`. Commit `feat: follow Apple's review and tell the owner the result`.

### Task B5: Checklist and docs

**Files:**
- Modify:
  - `src/releases/app-checklist.ts` and its test: one item;
  - `docs/notifications.md`, `docs/deployment.md`, `docs/HANDOFF.md` (the Unproven list), `docs/architecture.md`, `docs/progress.md`, `docs/api.md` if the shared secrets list is documented there;
  - `playbook/app.md`: a short "Store listing" section;
  - `templates/app/README.md`;
  - the spec: a dated note under section 3 recording the rulings that change it (pages on the API address, price Free only, rejection reason by link, the two owner steps).

**Interfaces:**
- Produces: the checklist item "App Review contact given".
  - It is done when the shared secret `app_review_contact` is stored and parses as `{firstName,lastName,phone,email}`, all non-empty.
  - Otherwise it waits for the owner and says where to enter it.
  - It never shows a value.
- Unproven, to verify on the first real launch:
  - that `eas metadata:push` accepts a config outside the project with an absolute screenshot path; otherwise copy it into `apps/mobile` and remove it after;
  - the `APP_IPHONE_67` slot taking 1290×2796 for the 6.9-inch requirement;
  - the `appPriceSchedules` free price-point lookup;
  - that `reviewSubmissions` with one `appStoreVersion` item is enough;
  - the age-rating fields EAS accepts after Apple's 2025 questionnaire change;
  - Better Auth's attempt limit applying to a code from `generateOTP`.

- [ ] **Step 1:** Write the failing checklist test: missing, invalid JSON, a field empty, and fine. Run it; FAIL.
- [ ] **Step 2:** Implement the item. Write the docs. `npm test`, `npm run lint`, `npm run typecheck` and `npm run build` all PASS. Commit `docs: the first App Store launch`.
