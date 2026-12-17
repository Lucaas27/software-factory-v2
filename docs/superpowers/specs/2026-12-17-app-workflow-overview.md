# New app workflow: overview

Agreed with the owner on 2026-12-17. Three projects carry it out, each with its own design:

1. [Design stage](2026-12-17-design-stage-design.md)
2. [App template and release path](2026-12-17-app-template-design.md)
3. [Production setup](2026-12-17-production-setup-design.md)

They are built in that order. Each is usable by itself: the design stage can produce approved designs before the
template exists, but goal 1 of a product needs the template.

## Why

The owner wants to describe a product in Slack and get the exact app they meant, on their phone and then in the stores,
without doing setup work. Today mobile work is limited: the owner cannot see what agents build on an iPhone, the
factory's product brief is text only, there is no standard stack, and going to production is different for every
repository. The owner plans to launch Sidequest and then build more mobile and web apps, so the path has to be the same
each time, cheap for many apps, and easy to follow from a phone.

## The flow

1. The owner describes a product to the lead in Slack.
2. The factory comes back with one strong design: brief, flow map, tappable mockups, style rules and the ordered goals.
   The owner shapes it in the Slack thread and approves it.
3. The factory creates the repository from the app template. Goal 1 is the real app with sample data, which the owner
   checks on their phone.
4. The lead runs the remaining goals in order. Every merge goes to staging and to the owner's phone, with a Slack message
   saying what changed.
5. When a goal is done, the lead proposes a production release. It goes out only when the owner taps **Release**.

## Decisions (all the owner's unless marked)

### Stack

- **Back end:** Cloudflare Workers, D1 for the database, R2 for files. One Cloudflare account for every app.
- **Web apps:** React on Cloudflare.
- **Mobile apps:** Expo (React Native): EAS Build makes and signs the apps, EAS Submit sends them to TestFlight and the
  stores, EAS Update sends new code to installed apps. Shorebird is not used.
- **Language:** TypeScript everywhere, from the app to the server.
- **Sign-in in apps:** Better Auth in the app's Cloudflare back end, users in the app's own D1 database. Emails through
  Resend's free plan. Both sit behind a small interface in the app so either can be swapped.
- **Sidequest:** the existing Flutter app stays as it is. Sidequest is rebuilt as the first app through this workflow.

### How apps are written

- **One repository per product:** `apps/mobile` (Expo), `apps/web` (only if the product has one), `apps/api` (Worker),
  `packages/shared` (types, zod data shapes, API client, pure business logic), `packages/ui` (design tokens), `design/`
  (the approved design).
- **One folder per feature** inside each app, never one folder per file type.
- Business rules are plain functions in `*.logic.ts` or `packages/shared`. Screens and API routes only connect things.
- Data shapes are written once in `packages/shared` and used by the API, the app and the web.
- Only `apps/api` touches the database, through numbered migrations.
- A feature does not import another feature's inside files. Shared code moves to `packages/shared`.
- Every app has a developer screen (fake data, jump to any state), left out of production builds.
- **Test-driven:** every change starts with a failing test, shown failing before the fix. A change to code with no change
  to tests is rejected unless it is marked docs or style only. Tests: Vitest for logic and API (the API in Cloudflare's
  local Worker runtime), React Native Testing Library and Testing Library for screens, Maestro (phone) and Playwright
  (web) for whole flows, and phone-size screenshots against the approved design. No mocking of our own code; fakes only
  at the edges (payments, AI, email).
- Build with data on the phone first, add the database after the screens are agreed.
- The security audit runs twice before a first launch, each run starting fresh.
- **Not done:** keys in chat or inside apps, switching off email confirmation, agents acting without asking.

### Design

- **House style:** Airbnb, with Apple's design guidelines as the rules underneath (touch sizes, safe areas, dark mode).
  Each product sets its own colours and personality in its design pack.
- The planner that writes product briefs designs, following a new design playbook.
- One strong design per product, which the owner shapes. Not two or three looks.
- Throwaway phone-size web mockups while the design is being shaped; goal 1 builds the real app from the approved ones.
- Mockups are served by the factory behind its sign-in while being shaped. Once approved they are saved in the repository
  and removed from the factory.
- No illustrations or generated images for now.

### Production

- Three places per app: preview (per pull request), staging (every merge, and the owner's TestFlight app), production
  (only by the owner's tap).
- The factory creates what it can for a new app and keeps a setup checklist it checks itself.
- Every merge: tests, staging, then an Expo update or a TestFlight build, then a Slack message with what changed and the
  preview link.
- **Every production release waits for the owner's tap.** A restore point of the live database is taken, the commit
  tried on staging goes out (built for production), live checks run, and a failure puts the previous version back.
  Database changes in a release only add; removals come in a later release, so the old version always still works.
- The phone app exists twice on the owner's phone: a staging app on TestFlight and the store app.
- The first store launch is its own goal. The factory prepares the pages, screenshots, text and reviewer account, and
  asks the owner for the name, price and age rating.
- Errors and outages reach Slack, using free tools.
- **No automatic paid growth.** Apps stay on free plans. The factory watches usage and the lead suggests an upgrade, with
  its cost, when it thinks one is needed. Nothing paid is switched on without the owner's tap.

- New product repositories are public, with the lead on and merging by itself; its stops still hold.

### Slack and the owner

- Slack says plainly what is happening and when, at every stage.
- When a secret is needed, Slack asks at that step and links to the dashboard page where it is entered. Values never go
  through Slack. Secrets every app uses (Cloudflare, Expo, App Store Connect, Resend) are entered once, as shared
  secrets, and copied into each new app repository by the factory.
- The owner creates accounts (Apple, Expo, Resend, domains) when asked.
- A Slack message on every merge to main, with what changed and the preview link.

## What already exists and is built on

- `product <repository>: …` in Slack: a text brief and phases the owner approves (`2026-12-17-product-brief-design.md`).
- Phases that start one after another, and the lead agent with its stops (`2026-12-16-lead-agent-design.md`).
- Slack chat with Approve and Allow buttons and thread replies (`2026-12-17-slack-chat-design.md`).
- Repository secrets in the dashboard, protected secrets through the gateway, agents asking for secrets.
- New-project goals that create a repository on approval.
- Phone-size screenshots of a pull request (`src/delivery/screenshots.ts`).

## Outside these projects

- The owner's Apple Developer Program, Expo, Resend and domain accounts.
- Changing the existing Flutter Sidequest.
- Android store launch details beyond what the template makes possible; iPhone comes first because the owner uses one.
