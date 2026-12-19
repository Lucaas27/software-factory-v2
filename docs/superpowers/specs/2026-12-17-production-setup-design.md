# Production setup

Project 3 of the [new app workflow](2026-12-17-app-workflow-overview.md).

## Intent

Taking an app to production works the same way for every app, needs the owner only for decisions and for what only they
have (accounts, keys, money), and never costs money the owner did not agree to. Today each repository is set up by hand
and differently, and Sidequest's production deploy is started by hand from GitHub.

## Goals

- For a new app the factory creates everything it can and shows a setup checklist it checks itself.
- A production release happens only when the owner taps **Release** in Slack, and it ships exactly what was on staging.
- A failed release puts the previous version back by itself, and the owner hears about it.
- The first store launch is a goal the factory prepares almost completely.
- Errors and outages reach Slack.
- Apps stay on free plans. The lead suggests an upgrade, with its cost, before a limit hurts; nothing paid is switched on
  without the owner's tap.

## Non-goals

- Automatic releases. Every production release waits for the owner's tap; loosening that per app is a later decision.
- Automatic upgrades to paid plans, or growth that bills by itself.
- Moving an app that outgrows D1 to another database. When it happens it is a goal of its own.
- Marketing, analytics and store optimisation after launch.

## What would make it a failure

- Something reaches production that the owner did not tap Release for.
- A bill arrives that the owner did not agree to.
- A release breaks production and the old version is not back within minutes.
- The live database is changed with no restore point.
- The owner is asked for the same secret twice, or asked in a way that puts its value in Slack.

## Three places per app

| | Where | Gets changes | Data |
| --- | --- | --- | --- |
| Preview | a private link per pull request | while a job works | sample data |
| Staging | `<app>-staging.<owner domain>` and the owner's TestFlight app | every merge, automatically | the staging database |
| Production | the app's own domain and the App Store | only by the owner's tap | the live database |

Each app has its own Workers, D1 databases and R2 buckets, one set for staging and one for production, in the one
Cloudflare account. The phone app exists twice: a staging app (its own bundle ID, on TestFlight only, on the staging
update channel) and the production app (the store one, on the production channel), so both can sit on the owner's phone.

## Who holds which credential

- Every step that changes Cloudflare runs inside the app repository's own GitHub workflows, using the repository's
  Actions secrets. The factory only starts a workflow (with the GitHub access it already has) and watches its result. It
  holds no Cloudflare write access itself, and no agent ever sees a production credential.
- The Cloudflare token the owner gives (once, for all apps; see the shared secrets in project 2) has only Workers, D1, R2
  and DNS permissions for the app zones. It has no Access or Tunnel permissions, so it cannot touch the factory's own
  protection even in the same Cloudflare account. Staging and production use the same token: Cloudflare cannot narrow a
  token to one database, so two tokens would protect nothing.
- For reading usage and checking the setup list, the factory keeps read-only tokens of its own (Cloudflare analytics and
  read, Expo, Resend), entered once as shared secrets.
- Staging resources are created in project 2. This project adds the production ones.

## 1. Setup, once per app

Part of goal 1 for a new app.

- A setup workflow in the repository creates the production Workers, D1 databases and R2 buckets. The factory starts it
  once the owner has tapped **Set up production** for the app; creating free resources is still a change to the
  account, so it waits for the owner like everything else in production. The factory generates the sign-in secret
  itself.
- The owner is asked in Slack, at the step that needs it and once only, for what only they have. Each message says what
  it is for and links to the repository's secrets page in the dashboard: "Focus Forest needs `RESEND_API_KEY` before
  sign-in can send emails. Add it here → <link>. I'll carry on with the rest." The factory carries on with whatever does
  not need it and picks the step up when the secret appears.
- Asked for later, when they are needed: a real domain (the owner buys it, about $10 a year through Cloudflare), store
  names, prices.
- The checklist: every item with a state (done, waiting for the owner, waiting for the factory, failed) that the factory
  verifies by checking the real thing, never by remembering it did it. `status <app>` in Slack shows it, and so does the
  dashboard.

## 2. Release

- When a goal's work has been on staging with no new errors for a while, the lead proposes a release in Slack: version,
  what changed in plain words, staging checks, and any database change described plainly ("adds a column, deletes
  nothing"). Buttons: **Release** and **Not yet**.
- A proposal names one commit: the last one of the finished goal, which has passed on staging. Merges keep going to
  staging meanwhile; tapping **Release** later still releases that commit, not whatever staging has reached by then.
  The message says if staging has moved on since.
- The lead proposes; only the owner's tap releases. The lead cannot release, as today.
- On **Release** the factory starts the repository's release workflow for that commit, which:
  1. takes a restore point of the production database (D1 Time Travel bookmark);
  2. runs production migrations;
  3. deploys that commit: the Worker and web built from it with production settings, and an EAS Update from it to the
     production channel. "What was tried" means the same commit, built for production; files cannot be moved as they are
     from the staging Worker to the production one, and the API address differs;
  4. runs live checks against production;
  5. reports back, and the factory tells the owner in Slack.
- Database changes in a release only add (new tables, new columns, new indexes). Removing or renaming is not supported for
  now (the migration check looks at every file, so a drop is refused in every later release too); the agent asks the
  owner. The app playbook says so, and the lead's existing stop on `DROP` catches the plain cases. This keeps "put the old version back" safe: old code still works on the new database.
- If a live check fails: the previous Worker version is put back, and Slack says what failed and
  that it was put back. The phone ships only after the live check passes, so it is never rolled back: if the phone step
  fails, the API and web stay live and phones stay on the last version. The database is not restored automatically; Slack offers **Restore database** with what it would
  undo, because restoring loses data written since.
- A release that needs a new store build goes to Apple's review (EAS Submit). Slack says when it was submitted and when
  Apple approves or rejects it, with Apple's reason.

## 3. First store launch

A goal of its own, proposed by the lead when the owner says the app is ready.

- The factory prepares: privacy and support pages on the app's web address, store screenshots from the screenshot tool,
  the description and keywords, a reviewer account with sample data, the two security audit runs.
- The owner is asked only for: the store name, the price, the age-rating answers, and the final **Submit**.

**Note, 2026-12-19: rulings made while building this section.**

- The privacy and support pages are on the API address (`/privacy`, `/support`), for every app, with or without a web app.
- The price is Free only, and only when the app has no price yet. A paid price stays the owner's step in App Store Connect.
- A rejection is told with a link to App Store Connect, not with Apple's reason, because Apple's API gives the state and not the reason.
- Two owner steps are added: App Privacy answers (Apple takes them only in App Store Connect, from a draft the launch job writes) and the App Review contact (a shared secret).
- Apple's review state is read by the repository's own workflow on the factory's hourly dispatch, so the factory holds no Apple key.

## 4. Watching production

- Errors from the Worker (Cloudflare's logs) and from the apps are summarised in Slack: new kinds of error, not every one.
- A free uptime check on each production address; an outage goes to Slack at once.
- Once a day the factory reads each app's usage on Cloudflare, Expo and Resend. When one reaches about 70% of a free
  limit, the lead tells the owner what is filling up, what happens at the limit (free plans refuse requests rather than
  bill), and what the upgrade would cost. It suggests; the owner decides.

## Scope

- iPhone and the App Store only. Android builds stay possible from the template; Google Play is a later project.
- Only repositories made from the app template. Today's Sidequest and the factory itself keep what they have.
- The factory's existing automatic release setting (`src/releases/automatic.ts`) is refused for app repositories, so
  it cannot release around the owner's tap.

## Approaches

- **The factory drives deploys through each repository's workflows, started by the owner's tap (chosen).** One way for
  every app, visible in GitHub, and the lead never holds production access.
- **The factory deploys directly with its own Cloudflare access.** Fewer moving parts, but production access sits in the
  factory itself and deploys are not visible in the repository.
- **Automatic releases after staging checks.** Rejected for now by the owner.

## Constraints

- Production credentials are used only by the repository's workflows, never by an agent or by the factory's own process.
- Secret values never appear in Slack, logs or pull requests.
- Nothing paid is created or switched on by the factory without a separate tap by the owner.

## Left to the builder

- How "quiet on staging" is measured and how long it waits.
- What the live checks are beyond a health check and sign-in working.
- Which free uptime service, and how app errors reach the factory.
- How usage is read from each service and how often the 70% mark is checked.
- Version numbering (the factory's existing release notes and versions are the obvious start).
