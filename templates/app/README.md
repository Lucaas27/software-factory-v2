# {{displayName}}

Monorepo for {{displayName}} ({{owner}}/{{name}}), created from the factory's app template.

## Layout

- `apps/*`: the apps (`api`, `mobile`, and `web` when the product has one).
- `apps/web`: the web app (Vite + React on Cloudflare static assets). `/dev` exists only outside production builds. <!-- web -->
- `packages/shared`: data shapes (zod schemas) and business rules shared by every app.

Run `npm install` once, then `npm run check` for format, lint, type check and every test.

Developer screen: `apps/mobile/metro.config.js` blocks `app/dev.tsx` and `src/dev/dev.screen.tsx` from release bundles
unless `APP_VARIANT` is `staging` or `development`, and `devEnabled()` is off by default outside staging and the dev server.

## Workflows

- `ci.yml`: on every pull request, `npm run check` and a check that tests changed with the code.
- `setup-staging.yml`: run by hand once (safe to repeat) after the factory creates the repository; makes the staging
  database, bucket and Worker secrets.
- `staging.yml`: on every merge to the main branch, checks, deploys staging, then ships an Expo update or, when native
  code changed, a TestFlight build. It leaves one marker comment on the commit; the factory reads it and tells Slack.
- `e2e.yml`: after a successful staging run, the Maestro flows (best effort) and Playwright for the web app.

The bundle ID has letters and digits only in each dot-separated part, so it is valid on iOS and Android. The Cloudflare
and Expo tokens come from the factory's shared secrets; the App Store Connect key is optional until a phone build is wanted.

## Placeholders

The factory fills these in when it copies the template into a new repository. They are written
as a name inside double curly braces in any text file.

| Placeholder   | Meaning                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------ |
| `name`        | The repository name as given.                                                                                      |
| `slug`        | The name lowercased: letters, digits and dashes, at most 40 characters. Used in Worker, database and bucket names. |
| `displayName` | The product name as people read it.                                                                                |
| `bundleId`    | The iOS and Android app ID (`ios.bundleIdentifier` and `android.package`), for example `app.acme.myapp`.           |
| `owner`       | The GitHub account or organisation that owns the repository.                                                       |

Package names inside the template are fixed (`app`, `@app/shared`) because npm rejects placeholders in names.

## Web-only lines

A line that exists only for the web app ends with `# web` (YAML), `// web` (TypeScript) or `<!-- web -->` (Markdown). The factory drops
those lines when the product has no web app. JSON files carry no marker: the `apps/*` workspace glob
simply matches nothing when `apps/web` is absent.

## Scripts

Each workspace owns its `typecheck` and `test` scripts. The root `check` runs Biome, then every
workspace's `typecheck` and `test`.

## Structure check

`npm run check` refuses an import into another feature's folder, both by relative path (`../other/x.ts`) and through an alias or package path (`@/features/other/x`). Share code through `packages/shared`. Only `apps/api` may use the D1 binding or SQL files.
