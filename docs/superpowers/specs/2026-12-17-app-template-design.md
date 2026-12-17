# App template and release path

Project 2 of the [new app workflow](2026-12-17-app-workflow-overview.md).

## Intent

Every new app starts the same way, on one stack the factory's agents know well, and every merge reaches the owner's iPhone
without anyone doing anything. Today there is no standard stack, and nothing the agents build reaches the owner's phone.

## Goals

- A new product's repository is created from one template with the agreed structure, tests and tooling already working.
- The playbook for these repositories holds the structure and test-driven rules as hard rules, and the factory enforces
  the ones code can check.
- Every merge to main reaches staging and the owner's phone: an Expo update within minutes, or a new TestFlight build
  when something native changed. A Slack message says what changed, with the preview link.
- The template costs nothing to run until an app has real users: free plans of Cloudflare, Expo and Resend.

## Non-goals

- Production releases and the setup checklist (project 3).
- Android store builds beyond what the template makes possible for later.
- Moving the existing Flutter Sidequest. It stays as it is.
- Web-only products are covered by the same template without `apps/mobile`; nothing more for them here.

## What would make it a failure

- An agent can merge a change with no test, or with code in the wrong place, and nothing says so.
- The owner's phone falls behind main without the owner being told why.
- A merge uses up a paid quota or creates a bill.

## The template

```
apps/mobile/       Expo app, Expo Router screens
apps/web/          React web app (removed when the product has none)
apps/api/          Cloudflare Worker: Hono, Better Auth, D1, R2
packages/shared/   types, zod data shapes, API client, pure business logic
packages/ui/       design tokens (from the approved design's tokens.json)
design/            the approved design
```

- One folder per feature in each app: `src/features/<feature>/` with `*.screen.tsx` (thin), `use-*.ts` (state and
  loading), `*.logic.ts` (pure rules) and their tests next to them.
- Sign-in: Better Auth in `apps/api` with its Expo plugin in `apps/mobile`. Sign in with Apple, Google, and an email code;
  no passwords. Email goes through a small `mailer` interface with a Resend implementation, so another sender can replace
  it. Better Auth is used only behind the app's own `auth` module for the same reason. The module ships in the template,
  tested against fakes, and switched off. It is switched on by the product's sign-in goal, which is when the owner is
  asked for what it needs: a Google OAuth client (iOS and web) and a Sign in with Apple key and Services ID. Goal 1
  never needs them.
- A developer screen in `apps/mobile` (and a page in `apps/web`): fake data generators, jump to any state, all left out
  of production builds.
- Data on the phone first: goal 1 works with sample data and no API calls. The API and database come in later goals.
- One command runs everything an agent must run before finishing: format, lint, type check, all tests.
- CI runs the same command on every pull request. The slow flows (Maestro on an Android emulator, Playwright for the web)
  run after a merge to main and before a release, not on every pull request.
- App repositories are public (owner, 2026-12-17), which keeps GitHub Actions free; the split above still keeps runs
  short. The factory watches Actions usage like the other free limits. Nothing secret or personal goes in a repository.

## Hard rules (the app playbook)

A playbook every job in these repositories gets:

- Every change starts with a failing test. The agent shows the failing run before writing the fix.
- Structure: feature folders, business rules only in `*.logic.ts` or `packages/shared`, data shapes only in
  `packages/shared`, the database only in `apps/api` through numbered migrations, no imports of another feature's inside
  files.
- No mocking of the app's own code; fakes only for payments, AI and email.
- Build to `design/`; match the approved mockups.

Enforced by code, not only by the playbook, so it holds whether the lead is on or not:

- A CI check in the template fails a pull request that changes code outside tests with no test change, unless its title
  marks it as docs or style only. The lead's review applies the same rule.
- A lint rule rejects imports across feature folders and database access outside `apps/api`.
- Migrations only add (see project 3); the playbook says so and the lead's existing `DROP` stop catches the plain cases.

## The release path to the phone

| Event | What happens |
| --- | --- |
| Pull request | CI checks. A web build of the app is published to a private preview link for the pull request. |
| Merge to main | API and web deploy to staging, staging migrations run, then an EAS Update to the staging channel. If native parts changed (Expo config, native modules, app icon, permissions), an EAS Build goes to TestFlight instead. |
| After either | Slack: what merged, in plain words, the preview link, and whether the phone gets it as an update or a new TestFlight build. |

- The owner's TestFlight app is the staging app: its own bundle ID (for example `….staging`), on the staging update
  channel. It installs once and then takes updates. The store app is a separate build (project 3).
- Staging needs a Worker, a D1 database, an R2 bucket and an address before the first merge can deploy. A setup workflow
  in the repository creates them, using the Cloudflare token from the shared secrets; the factory starts it when the
  repository is created. Production resources are project 3.
- Apple does not let an API key create an app's record in App Store Connect. Before the first TestFlight build the owner
  creates the record by hand, once per app (twice: staging and store app). Slack asks for it with the exact name and
  bundle ID to type, and the setup list shows it until the factory sees the record exists.
- Builds happen in Expo's cloud, so no Mac runner is needed and private repositories cost nothing on GitHub for this.
- Native changes are found by a fingerprint of the native parts, so a build is only made when needed (Expo's free plan
  allows 30 builds a month, with slower queues).
- If a build or update fails, Slack says so and the phone stays on the last good version.

## Accounts and secrets

- **Shared secrets**, new: a factory-wide list in the dashboard for secrets every app uses, entered once: the Cloudflare
  token (Workers, D1, R2 and DNS only), the Expo token, the App Store Connect key, the Resend key, and the factory's
  read-only usage tokens (project 3). Today's store is per repository only.
- When an app repository is created, the factory copies the shared secrets it needs into the repository's GitHub Actions
  secrets. Workflows put the ones the app needs at run time into Worker secrets. No agent sees them.
- Per-app secrets (Google and Apple sign-in) stay on the repository's secrets page.
- The owner is asked in Slack, at the step that needs it and only once, with a link to the right page. Values are never
  taken from Slack.

## Approaches

- **Expo services for builds, submission and updates (chosen).** No Mac runner, updates in minutes, free at this size.
- **Our own Mac build job on GitHub plus Shorebird-style updates.** More to keep working, and Mac minutes cost money on
  private repositories.
- **TestFlight builds only.** About 30 minutes per merge and Apple processing for every change.

## Left to the builder

- Package manager and monorepo tooling, the web framework's router, ORM or plain SQL for D1, exact lint setup.
- How the template is kept: a template repository, or files the factory writes when it creates the repository.
- How the factory learns that a build or update finished (polling Expo, or the workflow reporting back).
- How the per-pull-request preview is protected (the factory's existing Cloudflare Access is the obvious way).
