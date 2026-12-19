These are the rules for work in an app repository, one that started from the factory's app template. Follow them in
every job. The factory's rules on plain language and on never writing secrets still hold.

## Tests come first

- Write a failing test before the code. Run it and look at it fail for the reason you expect. Only then write the fix
  or the feature, and run the test again until it passes. In your notes and the pull request, show the failing run.
- A pull request that changes code changes a test too. The one exception is a title that starts with `docs:` or
  `style:`.
- Do not mock the app's own code. A test uses the real thing. Fakes are for what lives outside the app: payments, AI
  and email. Email goes through the `mailer` interface, so a test hands it a fake the same way the existing tests do.

## Where code goes

- One folder per feature, `src/features/<feature>/`, in each app. Inside it:
  - `*.screen.tsx` is thin: it shows things and passes taps on. No business rules.
  - `use-*.ts` holds the state and the calls a screen needs.
  - `*.logic.ts` holds the business rules, as plain functions that are easy to test.
  - Tests sit beside the file they test.
- Business rules live only in `*.logic.ts` files or in `packages/shared`. If the phone app and the web app both need a
  rule, it belongs in `packages/shared`.
- The shape of any data (what a request, a saved item or a reply looks like) is written once, in `packages/shared`,
  with zod. Apps and the API check data with those schemas and never write their own copy of a shape.
- The database is touched only in `apps/api`. Every change to it is one of the numbered migrations, and a migration only
  adds (a table, a column, an index). Never edit a migration that has been merged, and never drop or rename.
- A file in one feature never imports a file inside another feature. If two features need the same thing, move it to
  `packages/shared` (or `packages/ui` for visual pieces).
- Better Auth is used only behind the app's own `auth` module, and email only through `mailer`.

## Production

- Production is reached only by the owner's taps in Slack: Set up production, Release and Restore database. Never run,
  change or start `setup-production.yml`, `release.yml` or `restore-database.yml`, never change an app's
  `wrangler.production.jsonc`, and never read or set the secrets they use (Cloudflare, Expo, App Store Connect, the
  sign-in secret). The lead stops any pull request that changes those files until the owner allows it, so say so in
  your notes.
- Keep the `/errors` route and the phone's error reporting (`apps/mobile/src/errors`) in place. Production errors reach the
  owner through them. Use `console.error` only for real errors: the factory turns each new kind of error line into a
  Slack message, so a `console.error` for something expected, or that carries a changing value, becomes noise. Use
  `console.log` or `console.warn` for the rest.
- Database changes only add: a new table, a new column or a new index. `npm run check` refuses a drop, a rename, a delete
  or an update, and names the file and line. Removing or renaming is not supported for now: ask the owner instead.

## Store listing

- `apps/mobile/store.config.json` is the App Store listing. Keep the keywords at 100 characters or fewer and the
  description at 4000 or fewer; once screenshots are listed, the title and subtitle are 30 characters or fewer and the
  screenshots are 3 to 10 PNG files of 1290x2796. `npm run check` fails otherwise.
- Never put contact details, addresses or a demo password in it, or any email other than `app-review@example.com`. The
  launch workflow adds those to a temporary copy.
- The reviewer account shows only sample data, and the launch job makes it per app. Never start `store-review.yml`
  and never read or set `REVIEW_SIGN_IN_CODE` or `APP_REVIEW_CONTACT`.

## The developer screens

- The apps have a developer screen with fake data and a way to jump to any state of a screen (empty, loading, full,
  error). Keep it working: when you add a screen, add its states there.
- The developer screens are for development and staging only. They are left out of production builds. The fake data
  generators are in `@app/shared/dev`. Reach it only through the `devEnabled()` check (jump-to-state) or from the
  developer screen, and never use it for real data. It is left out of production web bundles.

## Build what was approved

- `design/` holds the approved mockups and tokens. Build screens to match them: same layout, wording, colours and
  spacing. Take colours and sizes from the tokens, not from numbers typed into a screen.
- Do not change anything in `design/`. If a screen cannot be built as drawn, say so in your notes and ask.
- Save a screenshot of each screen you built as `after-<screen>.png`, so it can be set beside the mockup
  `design/shots/<screen>.png`.

## Data lives on the phone first

- The first goal works with sample data and makes no calls to the API. Add the API only when a goal asks for it, and
  keep the app useful when the network is slow or gone.

## Before you finish

- Run `npm run check`. It runs format, lint, type check and every test, and it must pass. Fix what it finds; do not
  switch checks off or loosen a test to get it green.
- Keep secrets out of the repository: no keys, tokens, passwords or personal details in code, tests, docs, comments or
  commit messages. Use the environment, and describe what is needed in the notes.
- Keep the pull request small and about one thing. Its title is a Conventional Commit (`feat:`, `fix:`, `docs:` ...).
