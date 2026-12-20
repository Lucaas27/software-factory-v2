# {{displayName}}

Monorepo for {{displayName}} ({{owner}}/{{name}}), created from the factory's app template. It is a web product: an
API and a web app, and no phone app.

## Layout

- `apps/api`: the API (Hono on a Cloudflare Worker, with D1 and R2).
- `apps/web`: the web app (Vite + React on Cloudflare static assets). `/` and `/home` show the sample feature; `/dev`
  exists only outside production.
- `packages/shared`: data shapes (zod schemas) and business rules shared by the apps.
- `packages/ui`: design tokens.

Run `npm install` once, then `npm run check` for format, lint, type check and every test.

## Workflows

- `ci.yml`: on every pull request, `npm run check` and a check that tests changed with the code. It uses no secret, so
  a pull request never reaches one.
- `setup-staging.yml`: started by the factory once after it creates the repository (safe to run again by hand); makes
  the staging database, bucket and Worker secrets, deploys the API once, then starts `staging.yml`.
- `staging.yml`: on every merge to the main branch (and when `setup-staging.yml` starts it), checks and deploys the
  staging API and web app. It leaves one marker comment on the commit; the factory reads it and tells Slack.
- `setup-production.yml`: started by the factory only when the owner taps Set up production (safe to run again). It
  takes the input `marker_sha`, a main-branch commit that gets the result marker. It makes the production database
  and bucket, deploys the API and the web app once, sets `BETTER_AUTH_SECRET` once (never overwritten) and
  `RESEND_API_KEY` when present, then leaves a `setup` marker. Production runs on `workers.dev` addresses.
- `release.yml`: started by the factory only when the owner taps Release. Inputs `sha` (a full main-branch commit) and
  `version` (like `1.2.3`). It runs `npm run check`, builds the web app, records a restore point (the database
  bookmark and the running Worker versions), applies the migrations and deploys the API and the web app. Then
  `scripts/live-check.mjs` calls `/health` and the web page. If a live check does not pass, each Worker whose deploy
  started goes back with `wrangler rollback`. The database is never restored here.
- `restore-database.yml`: started by the factory only when the owner taps Restore database after a release. Inputs
  `bookmark` and `sha`, both checked first. Its one Wrangler command is
  `wrangler d1 time-travel restore <slug>-production --bookmark ...`: everything written to the production database
  after the restore point's time is lost. It deploys nothing and leaves a `restore` marker.
- `e2e.yml`: after a successful staging run, Playwright for the web app.

The Cloudflare token comes from the factory's shared secrets.

## Privacy and support pages

The API serves `GET /privacy` and `GET /support` as plain HTML. The text lives in
`apps/api/src/features/pages/privacy.ts` and `support.ts`. The support page shows the Worker variable `SUPPORT_EMAIL`
when it is set.

## Placeholders

The factory fills these in when it copies the template into a new repository, in any text file: `name` (the repository
name), `slug` (lowercase letters, digits and dashes, used in Worker, database and bucket names), `displayName`,
`bundleId` and `owner`.

## Scripts

Each workspace owns its `typecheck` and `test` scripts. The root `check` runs Biome, then every workspace's
`typecheck` and `test`, the script tests, the structure check and the migrations check.

## Structure check

`npm run check` refuses an import into another feature's folder, both by relative path and through an alias or package
path. Share code through `packages/shared`. Only `apps/api` may use the D1 binding or SQL files.

## Migrations only add

`npm run check` runs `scripts/check-migrations.mjs` over `apps/api/migrations/*.sql`. It allows `CREATE TABLE`,
`CREATE INDEX`, `CREATE UNIQUE INDEX`, `ALTER TABLE ... ADD COLUMN` and `INSERT`. Anything else fails with the file and
line. Removing or renaming is not supported for now; ask the owner.

## Production marker

`node scripts/production-marker.mjs '<json>'` prints the comment that the production workflows leave on a commit. The
factory reads the Worker addresses and the database ID from it to check uptime. The last marker in a comment wins.

## Workers Logs

Both Worker configs enable observability, so the factory can read errors from Workers Logs.
