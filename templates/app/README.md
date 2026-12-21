# {{displayName}}

Monorepo for {{displayName}} ({{owner}}/{{name}}), created from the factory's app template.

## Layout

- `apps/*`: the apps (`api`, `mobile`, and `web` when the product has one).
- `apps/web`: the web app (Vite + React on Cloudflare static assets). `/` is a front page with the app's name and a download button; `/home` is the sample feature. `/dev` exists only outside production builds. <!-- web -->
- The front page finds its own download link: it asks Apple (`itunes.apple.com/lookup`) for the app by its bundle ID, and until the app is live it says "Coming soon on the App Store". Nothing needs changing when the app goes live. The lookup asks the UK storefront (`storeCountry` in `apps/web/src/store-links.ts`, `"gb"`; use `"us"` or another two-letter code to change it). An app that is not on sale there is not found: change the country, or set `storeLinks.appStore` to its store page's https address. The page is a Cloudflare Worker serving static files, named `<slug>-web-production`. <!-- web -->
- `packages/shared`: data shapes (zod schemas) and business rules shared by every app.

Run `npm install` once, then `npm run check` for format, lint, type check and every test.

Developer screen: `apps/mobile/metro.config.js` blocks `app/dev.tsx` and `src/dev/dev.screen.tsx` from release bundles
unless `APP_VARIANT` is `staging` or `development`, and `devEnabled()` is off by default outside staging and the dev server.

## Workflows

- `ci.yml`: on every pull request, `npm run check` and a check that tests changed with the code. It uses no secret, so
  a pull request never reaches one; there are no per-pull-request web previews until secrets can be limited to an
  environment.
- `setup-staging.yml`: started by the factory once after it creates the repository (safe to run again by hand); makes
  the staging database, bucket and Worker secrets, deploys the API once, then starts `staging.yml`.
- `staging.yml`: on every merge to the main branch (and when `setup-staging.yml` starts it), checks, deploys staging,
  then ships an Expo update or, when native code changed, a TestFlight build. It also publishes the phone app as a web
  page (`expo export --platform web`, Worker `<slug>-phone-staging` from `apps/mobile/wrangler.preview.jsonc`) with
  `design/` at `/design/`, so the phone app can be looked at before there is a phone build; a failure there stops
  nothing. It leaves one marker comment on the
  commit; the factory reads it and tells Slack. The very first run can fail at the API step if setup has not finished;
  the run `setup-staging.yml` starts at its end replaces it.
- `setup-production.yml`: started by the factory only when the owner taps Set up production (safe to run again). It
  takes the input `marker_sha`, a main-branch commit that gets the result marker, and refuses anything else. It makes
  the production database and bucket, deploys the API (and the web app) once with `wrangler.production.jsonc`, sets
  `BETTER_AUTH_SECRET` once (never overwritten) and `RESEND_API_KEY` when present, then leaves a `setup` production
  marker on `marker_sha`. Only the run that creates the database deploys; a second run never deploys (use Release) but still sets the secrets. If a first run stopped after creating the database and before deploying, run it again with `redeploy` ticked; the factory never sets it. Production runs on `workers.dev` addresses with sign-in off.
- `release.yml`: started by the factory only when the owner taps Release. Inputs `sha` (a full main-branch commit; it is
  checked out and also gets the marker) and `version` (like `1.2.3`), both checked first. It runs `npm run check`,
  builds the web app, records a restore point (the database bookmark and its time, and the running API and web Worker
  versions; an unreadable or empty answer stops the run), applies the migrations and deploys the API (and web app).
  Then `scripts/live-check.mjs` calls `/health` and the web page (5 tries, 10 seconds apart). If a deploy was started
  and a live check did not pass (or the run was cancelled), each Worker whose deploy started goes back with
  `wrangler rollback`. The database is never restored here. Only after the checks pass does the phone move: an Expo
  update when the native fingerprint matches the last successful production release, otherwise a build uploaded to App
  Store Connect. Without the keys a needed phone step is skipped (`kind: none`, with a reason), the release still
  counts, and the marker holds no fingerprint, so the next release builds. A phone failure after passing checks leaves
  the Workers live (`ok: false`, `deployed: true`). The marker carries the bookmark only when migrations were attempted.
- `restore-database.yml`: started by the factory only when the owner taps Restore database after a release. Inputs
  `bookmark` (the restore point that release recorded) and `sha` (the released commit; it is checked out and gets the
  marker), both checked first, and `sha` must be on the main branch. Its one Wrangler command is
  `wrangler d1 time-travel restore <slug>-production --bookmark ...`: everything written to the production database
  after the restore point's time is lost. It deploys nothing and leaves a `restore` marker (`deployed: false`).
- `store-review.yml`: started by the factory only, never by a push. Inputs `action` (`submit` or `check`), `sha` (the
  released commit; checked out, must be on the main branch, and gets the marker), `api_url` (the production API address),
  `after` (an ISO time or empty) and `version` (`x.y.z`, needed for `check`), all checked first. It shares the
  `production` concurrency group, so it never overlaps a release. `submit` runs the listing check, finds the newest
  processed build of the store app (only one uploaded after `after` when that is set), makes the App Store version from
  the build's own version, then in one step: makes a 6-digit reviewer code, masks it and each field of the
  `APP_REVIEW_CONTACT` secret (JSON `firstName`, `lastName`, `phone`, `email`; a field with more than one line is refused, since masking covers only the first line), writes a temporary listing
  (`scripts/store-submit.mjs listing`: the privacy and support addresses, the contact and, when `review.demoRequired`,
  `app-review@example.com` with the code), copies it over `apps/mobile/store.config.json` in the throwaway checkout, runs
  `eas metadata:push --profile production`, puts the original file back and removes every copy, and sets the Worker
  secrets `REVIEW_SIGN_IN_CODE` and `SUPPORT_EMAIL`. Then it attaches the build, sets the price to Free only when the app
  has no price schedule, and sends the version to review. With no build yet the run succeeds with state
  `waiting_for_build`. If the code was set and the send failed, the version's state is read: the code is deleted when the send never reached Apple's review (the version is still editable and no submission is waiting or in review) or the review has ended; it stays while Apple may be reviewing, the state cannot be read, or the submit request got no answer or a 5xx (Apple may have taken it). A refusal (4xx) means Apple took nothing, so that case reads the state as above. A kept code stays on the Worker until the next send replaces it, and the marker's reason says so (`The reviewer code is still set on the production Worker.`), so the factory tells the owner. A leftover ready-to-send submission for another version has that item removed first. `check` reads the
  version's review state and, once it is `approved`, `rejected` or `cancelled`, deletes `REVIEW_SIGN_IN_CODE` first (a
  secret already gone is fine). The state is reported even when that delete fails: the marker is then `ok: true` with the
  state and the reason `The reviewer code could not be removed.`, and the factory tells the owner. A check that cannot read
  Apple's state is a failed marker, which the factory tries again an hour later. Each run leaves one `store` marker.
- `e2e.yml`: after a successful staging run, the Maestro flows (best effort) and Playwright for the web app.

The bundle ID has letters and digits only in each dot-separated part, so it is valid on iOS and Android. The Cloudflare
and Expo tokens come from the factory's shared secrets; the App Store Connect key is optional until a phone build is wanted.

## Privacy and support pages, and the reviewer's sign-in

The API serves `GET /privacy` and `GET /support` as plain HTML for every app, with or without a web app. The text lives in
`apps/api/src/features/pages/privacy.ts` and `support.ts`; the launch job edits it to fit the app. The support page shows
the Worker variable `SUPPORT_EMAIL` when it is set, and otherwise says to write through the app's settings.

Apple's reviewer signs in as `app-review@example.com`. When the Worker secret `REVIEW_SIGN_IN_CODE` is exactly six digits,
that address gets the code from the secret and no mail is sent for it. Without the secret, or with any other value, the
address signs in like anyone else, by mail nobody receives. The secret is set only while a review is pending and removed
when it ends; the account shows only sample data.

The code is the same at every request, so Better Auth's own limit (3 wrong tries per code, started again by each new code
request) cannot stop guessing. The reviewer address therefore has a count of its own: 10 wrong codes in all for one code
value, kept in the D1 table `reviewer_code_tries` under a SHA-256 of the code (migration `0002_reviewer_code_tries.sql`).
A wrong code on any route that takes one counts. Once the count is reached the fixed code is refused and no longer handed
out again: a new code request makes a random one that is mailed to nobody. A new review has a new code, so it starts at 0.

## Store listing

`apps/mobile/store.config.json` is the App Store listing that `eas metadata:push` reads (`submit.production.ios.metadataPath` in `eas.json`). It holds the name (`title`), subtitle, description, keywords, categories, age-rating answers (`advisory`, at their lowest values until the launch job sets them), release choice and reviewer notes. Screenshot paths are relative to `apps/mobile`; the starting file lists none, and `store/screenshots/` is where they go. `store/app-privacy.md` is a draft of the App Privacy answers, which Apple takes only in App Store Connect.

The file never holds the privacy and support addresses, contact details or demo sign-in: the launch workflow adds them to a temporary copy at push time. `npm run check` runs `scripts/store-check.mjs`, which fails when the keywords over 100, the description over 4000, the iPhone screenshots are not 0 or 3 to 10 PNG files of exactly 1290x2796, one of those added fields is present, or any value contains an `@` other than `app-review@example.com`. The title and subtitle must be 30 characters or fewer once screenshots are listed; the starting file has none, because a new app's display name may be longer.

## First phone build

The phone app needs an Expo project. The factory creates it with its Expo token when the product is approved and
fills in `expoProjectId` and `expoOwner` (the Expo account) at the top of `apps/mobile/app.config.ts`. If it could not,
the approval message says why, the ID is the placeholder `EAS_PROJECT_ID_PLACEHOLDER`, and the phone build waits.

1. Only if the ID is still the placeholder: sign in to Expo (`npx eas-cli login`) and run `npx eas-cli init` in this
   repository, or create the project on expo.dev. Put its project ID in `expoProjectId` and the Expo account name in
   `expoOwner`.
2. Create the app in App Store Connect with the name and the two bundle IDs (production, and the same with `.staging`)
   the approval message gave.
3. Add the App Store Connect key in the factory's Settings. Saving it starts `setup-signing.yml`, which makes the
   iOS distribution certificate and the staging and production provisioning profiles with the key
   (`scripts/ios-signing.mjs`; a build cannot make the first ones itself). The next staging run builds the app and
   sends it to TestFlight. If the signing setup did not run, start "Set up iOS signing" from the Actions tab.
   Before each build, `scripts/submit-profile.mjs` looks up the App Store Connect app by bundle ID and puts its ID
   and the key in the `eas.json` submit profile, which Expo needs to send a build without asking.

The first status message in Slack may report a failure until these steps are done.

## Placeholders

The factory fills these in when it copies the template into a new repository. They are written
as a name inside double curly braces in any text file.

| Placeholder     | Meaning                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------ |
| `name`          | The repository name as given.                                                                                      |
| `slug`          | The name lowercased: letters, digits and dashes, at most 40 characters. Used in Worker, database and bucket names. |
| `displayName`   | The product name as people read it.                                                                                |
| `bundleId`      | The iOS and Android app ID (`ios.bundleIdentifier` and `android.package`), for example `app.acme.myapp`.           |
| `owner`         | The GitHub account or organisation that owns the repository.                                                       |
| `expoProjectId` | The Expo project's ID, or `EAS_PROJECT_ID_PLACEHOLDER` when the factory could not create it.                       |
| `expoOwner`     | The Expo account that owns the project, or empty with the placeholder.                                             |

Package names inside the template are fixed (`app`, `@app/shared`) because npm rejects placeholders in names.

## Marked lines

A line that exists only for the web app ends with `# web` (YAML), `// web` (TypeScript) or `<!-- web -->` (Markdown). The factory drops
those lines when the product has no web app. JSON files carry no marker: the `apps/*` workspace glob
simply matches nothing when `apps/web` is absent.

Lines that exist only for the phone app work the same way with `# phone`, `// phone` or `<!-- phone -->`. A run of lines sits between a
`phone-start` and a `phone-end` comment line. The factory drops them, the folder `apps/mobile`, the store scripts and `store-review.yml`
when the plan says the product has no phone app, and puts `README.web-only.md` in place of this file. It also takes the phone packages out of
the root `package.json`.

## Scripts

Each workspace owns its `typecheck` and `test` scripts. The root `check` runs Biome, then every
workspace's `typecheck` and `test`.

## Structure check

`npm run check` refuses an import into another feature's folder, both by relative path (`../other/x.ts`) and through an alias or package path (`@/features/other/x`). Share code through `packages/shared`. Only `apps/api` may use the D1 binding or SQL files.

## Migrations only add

`npm run check` runs `scripts/check-migrations.mjs` over `apps/api/migrations/*.sql`. It allows `CREATE TABLE`, `CREATE INDEX`, `CREATE UNIQUE INDEX`, `ALTER TABLE ... ADD COLUMN` and `INSERT` (seed rows). Anything else (drop, rename, delete, update) fails with the file and line. Removing or renaming is not supported for now; ask the owner. Comments and string literals are ignored.

## Production marker

`node scripts/production-marker.mjs '<json>'` prints the `<!-- factory-production {json} -->` comment that the production workflows leave on a commit. The JSON has `step` (`setup`, `release`, `restore` or `store`) and `ok`, and may carry `version`, `kind` (`update`, `build` or `none`), `rolledBack`, `deployed` (true when the API and web app are live on this commit at the end of the run), `bookmark`, `bookmarkAt` (ISO time), `reason` (cut at 300 characters) and `fingerprint` (at most 128). It may also carry `apiUrl` and `webUrl` (public `https://` addresses with no path, port or trailing slash) and `databaseId` (36 characters of `0-9a-f-`); the factory uses them to check uptime and name apps in usage reports. A field that does not match is dropped, never failing the marker. `setup-production.yml` puts `databaseId` in its marker, and the addresses on the run that deploys (a deploy that prints none just leaves them out); `release.yml` puts the addresses in whenever the deploy steps printed them, on success and on failure. The `store` step may carry `state` (`waiting_for_build`, `submitted`, `in_review`, `approved`, `rejected` or `cancelled`; any other value is refused), `appId` (digits only; anything else is refused) and the `version` it concerns; a failed run has `ok: false` and a `reason`. The last marker in a comment wins.

## Workers Logs

Both API Worker configs set `"observability": {"enabled": true}`, so the factory can read errors from Workers Logs. The web Worker serves static assets only and has no script, so it is left alone. `POST /errors` takes phone error reports (JSON `message`, and optionally `stack`, `fatal`, `version`, `updateId`; at most 8 KB; 30 a minute per isolate, and every request counts toward that cap, valid or not) and logs one `phone-error` line. The route has no login, so anyone who knows the API address can add a bounded line of plain text (at most 200 characters, 5 lines a message, one Slack message per app per 15 minutes) to the owner's Slack; it is never markup. After each Resend send the mailer logs a `resend-quota` line from Resend's daily and monthly quota headers.

## Phone errors

The phone app reports its JavaScript errors (`apps/mobile/src/errors/report.ts`) to its own API's `/errors` route: the global handler is chained, and the root layout exports an Expo Router `ErrorBoundary`. The API address comes from `EXPO_PUBLIC_API_URL`, which `staging.yml` and `release.yml` set from the API deploy step in the env of the `eas update` step, so an update bakes it into the bundle. When it is absent (development, or a store build before its first update; EAS cloud builds do not get the runner's env) nothing is reported. So a build-only release reports errors only after its next update. In `staging.yml` a deploy that does not print the API address only warns (the address is left empty and the phone does not report); `release.yml` still fails, because its live checks need the address.

## Unproven

These shapes come from the Wrangler and EAS CLI documentation and source, not from a real production release. Each reader
(`scripts/release-facts.mjs`) refuses what it does not recognise, so the release stops with a fixed sentence.

- `wrangler d1 time-travel info <db> --json` is expected to print an object with a `bookmark` string. Its time is taken
  from `created_at`, `timestamp` or `time` when one is an ISO time, otherwise it is the time the command was asked.
- `wrangler deployments list --name <worker> --json` is expected to print an array of deployments with `created_on` and
  `versions: [{ version_id, percentage }]`. The newest one must hold exactly one version at 100 percent.
- `wrangler rollback <version id> --name <worker> --message ...` is expected to run without a prompt.
- Wrangler's deploy output is expected to print the `https://<worker>.<subdomain>.workers.dev` address.
- Rolling back a web Worker that serves static assets is expected to work like any other Worker.
- `eas-cli update --branch production --message ... --non-interactive` is expected to publish a new update group and
  exit 0 without a prompt. Its output (the update group) is not parsed, and the phone is never rolled back: it runs only
  after the live check passed.
- `eas-cli build --platform ios --profile production --non-interactive --auto-submit` with an App Store Connect key
  (`EXPO_ASC_API_KEY_PATH`, `EXPO_ASC_KEY_ID`, `EXPO_ASC_ISSUER_ID`) is expected to upload the build without asking for an
  Apple sign-in. Not run against a real account.
- The `GITHUB_TOKEN` of a dispatched run is expected to be allowed to post the marker comment on the run's input `sha`
  (or `marker_sha`), which is not the commit the run started from.
- `wrangler d1 time-travel restore <db> --bookmark ...` asks "OK to proceed (y/N)" with a default of no. The Wrangler
  source answers yes without asking when it runs in CI (GitHub sets `CI=true`), and `restore-database.yml` relies on that. The
  documentation also lists `--force` (`-f`), but it is not used because the source read here shows no such flag. The step
  runs it with `--json`, which skips the prompt, and requires the JSON result's `bookmark` to equal the bookmark asked for
  (`restoredBookmark` in `scripts/release-facts.mjs`); that field name is read from Wrangler's source and is unproven
  against a real restore. Any other answer fails the step with a fixed sentence.

- `store-review.yml` and `scripts/store-submit.mjs` have never run against Apple. Not confirmed:
  - the shapes of the App Store Connect requests: the `include=preReleaseVersion` link that gives a build its version, the
    `appVersionState` field (the older name `appStoreState` is read too), the 404 that means "no price schedule", the
    `appPriceSchedules` body with its `${price1}` placeholder, and the review submission calls;
  - that `PENDING_APPLE_RELEASE` is the state an automatic release waits in (it counts as approved);
  - that `eas metadata:push --profile production` works with an App Store Connect key from the environment
    (`EXPO_ASC_API_KEY_PATH`, `EXPO_ASC_KEY_ID`, `EXPO_ASC_ISSUER_ID`) and no prompt, reads the file copied over
    `apps/mobile/store.config.json` with its relative screenshot paths, and puts the listing on `apple.version`, which the
    temporary copy sets to the chosen build's version (the field is used but not yet run against Apple);
  - that `wrangler secret delete` runs without a prompt in CI and says "not found" for a missing secret;
  - that `ios.config.usesNonExemptEncryption: false` in `app.config.ts` is enough for Apple to skip the export compliance
    question;
  - that a retry finds a half-made review submission with `filter[state]=READY_FOR_REVIEW&filter[platform]=IOS`;
  - that `filter[state]=WAITING_FOR_REVIEW,IN_REVIEW` takes a comma-separated list (`unsent` uses it), and that
    `DELETE /v1/reviewSubmissionItems/{id}` removes an item from a READY_FOR_REVIEW submission.
  - that the `APP_IPHONE_67` slot takes 1290x2796 for the 6.9-inch requirement, that the free price-point lookup finds a
    free tier, that one `appStoreVersion` item is enough in a review submission, and which age-rating fields EAS accepts
    after Apple's 2025 questionnaire change.

  Proven by a test: the reviewer code stops working after 10 wrong tries in all, across new code requests
  (`apps/api/src/auth/auth.test.ts`). The count is keyed on an HMAC of the code with `BETTER_AUTH_SECRET`, so the table
  does not hold a reversible hash; without the secret the fixed code is off.
- The production build step writes the release's version into `build.production.env.APP_VERSION` of `apps/mobile/eas.json`
  in its throwaway checkout, so each build carries its release's version (Apple refuses a new build on an approved
  version). The version is passed through eas.json's profile env, which is not yet run against EAS: that EAS uploads the
  edited working tree and builds with it is unconfirmed.

### Watching production

The factory reads this app's Workers Logs and the account's usage with its own read-only tokens. These have not run
against a real account (the same list is in the factory's `docs/HANDOFF.md`):

- The telemetry query's filter keys: `$metadata.level` equal to `error` and `$workers.outcome` equal to `exception`. If
  neither key matches, no error is ever seen and nothing says so. The answer shape (`result.calculations[0].aggregates`
  with `count` and `groups`), the group limit of 100, and that a `$metadata.message` group may be null (counted as "(no
  message)") are from the documentation, not seen live.
- `GET /accounts` with a token that has only Account Analytics Read and Workers Observability Read: it may need more, or
  refuse. The factory then cannot find the account and every Cloudflare read fails with a fixed sentence.
- The Cloudflare GraphQL fields: `d1AnalyticsAdaptiveGroups` with `rowsRead` and `rowsWritten`,
  `d1StorageAdaptiveGroups` with `databaseSizeBytes`, `workersInvocationsAdaptive` with `scriptName`, the R2 datasets,
  and the variable types `Date!` and `Time!`. A wrong field fails only its own dataset (each has its own query), and that
  dataset's metrics are listed as "Could not read". Whether the token also needs R2 or D1 permissions is not known.
- The GraphQL account variable is declared `$accountTag: string!` (lowercase `string`); whether Cloudflare accepts that
  spelling for its `String!` type is unproven. If not, every Cloudflare usage read fails and is listed as "Could not read".
- Workers Logs' free daily allowance, and that logging stops (and does not bill) past it. If it stops, errors after that
  point are not seen that day.
- The Resend quota headers (`x-resend-daily-quota`, `x-resend-monthly-quota`): the template logs them only when they
  are whole numbers, and reads them as the count used. Their real value format, whether they are team-wide, and whether
  a day without a send gives no line, are unknown. The events view the factory reads them with (filter on `resend-quota`,
  `result.events.events[]`) is also unproven, and so is its order: the factory asks only for yesterday (00:00 to 00:00
  UTC) so a full answer of 500 events cannot hide the day, logs when an answer is full, and asks for 7 days only when
  yesterday has no line, for the monthly count.
- Expo's GraphQL usage query (`meActor { accounts }`, then `account.byId.usageMetrics.byBillingPeriod`, metrics
  `UNIQUE_UPDATERS` and `BUILDS`), copied from eas-cli: whether a robot with the Viewer role may read it. When it cannot,
  the checklist item fails and the daily message says "Could not read: Expo usage".
- `ErrorUtils` and unhandled promise rejections on Hermes: the phone chains the global handler and exports an Expo
  Router `ErrorBoundary`, but whether Hermes sends rejected promises through the handler is not confirmed, so some
  phone errors may not be reported.
- The phone report appears in Workers Logs as the JSON line the API writes (`phone-error`), and Worker names are assumed
  to be `<slug>-api-<stage>` and `<slug>-web-<stage>` from the repository name.
- R2 and D1 storage readings are a peak over yesterday and today, not a GB-month average. R2 bills by average, so the
  warning level can run ahead of the bill.
- Whether a Workers dataset limit of 10,000 groups truncates a very large account (it is not logged).
