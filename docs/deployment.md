# Deployment

One way to run it, anywhere: Docker Compose. The image holds the app, its built-in worker and the agent CLIs (Claude
Code, Codex, Copilot, `git`, `gh`) and builds for amd64 and arm64.

## Compose

```sh
docker compose up -d --build        # local: open http://localhost:3000, no sign-in, this machine only
```

Setting `FACTORY_PUBLIC_ORIGIN` in `.env` turns sign-in on (see below). There are two containers from one image:
`factory` (the dashboard and API) and `worker` (runs the jobs). They share two named volumes: `factory-data`
(database, keys, clones, agent homes) and `factory-home` (CLI caches). The port is published on `127.0.0.1` only.

**Update with `scripts/deploy.sh`**, as root in the install folder. It does the whole deploy:

1. **Backs up**, by starting the systemd service `factory-backup.service`. A failed backup stops the deploy before
   anything changes. A host without that service is told that no backup was taken; see [Back up](#back-up).
2. **Updates**: pulls, rebuilds and restarts, as below.
3. **Checks**, half a minute later, what the worker and the gateway logged since, that neither keeps restarting, and
   that agents are still kept apart from the factory's files (`scripts/check-isolation.mjs`). The dashboard answering
   is not enough: it does so even when no job can run.

The last line says `DEPLOY OK`, or `DEPLOY FAILED` with the reason, and then it exits with an error. It does not go back
to the version before. A change to the script itself takes effect from the next deploy.

The worker restarts only when the change touches code it runs, and then it is drained first: it stops taking jobs,
finishes the running one and exits (`--force` skips the wait and interrupts the job, which can be retried). A
dashboard-only update leaves the worker and its job alone; a heartbeat that cannot reach the dashboard for a few seconds is retried, and the lease survives. A job
that finishes in the same few seconds can have its final report refused; it is then interrupted and can be retried.
The dashboard is unavailable for about 15 seconds while it restarts.

The build cache is kept, up to 5 GB, so an update only redoes what changed. Images the update replaced are removed
(all dangling images on the machine, including other projects'). This needs Docker 28 or newer.

The image also carries Flutter (version pinned by `FLUTTER_VERSION` in the `Dockerfile`; set it empty to leave it out and
save about 1.5 GB). Its cache folder is writable by agent sandboxes through `FACTORY_AGENT_WRITABLE_DIRS`.

**Screenshots.** The image carries Chromium and a `factory-screenshot` command, and agents are told to capture visible
changes before and after. The images are shown on the job (kept 7 days) and, for GitHub, in the pull request. For that
they are committed to a `factory-screenshots` branch that is rewritten as a single commit and drops files older than 7
days, so the repository does not grow. If a branch of that name holds anything else, it is left alone and the pull
request says so. Images cannot be masked, so jobs should only show test data. `factory-screenshot` takes an address,
a folder or a single local page (`page.html`), then `--size 390x844` and `--scale 1` when one sharp-then-smaller capture
is not wanted; the designing planner uses it on each mockup page. Schemes other than http and https are refused.

**Connections.** The `gateway` service makes the calls a job makes to an outside MCP server, so the job never holds the
token. It publishes no port and is reached only by jobs, over the Compose network, with a pass that ends
with their attempt. Add a connection in Settings and tick its tools per repository; this needs sign-in, and with sign-in off the gateway
serves nothing. The gateway is held to 1 GB of memory. For a server that signs people in by browser, press **Sign in**
on the connection; the service sends you back to `<FACTORY_PUBLIC_ORIGIN>/api/v1/connections/oauth/callback`.

**Public access with a Cloudflare Tunnel.** Create a tunnel in Cloudflare Zero Trust, point its public hostname at
`http://factory:3000`, and put `TUNNEL_TOKEN=...` in `tunnel.env` (a separate file, so agents never see it):

```sh
docker compose --profile tunnel up -d --build
```

The tunnel only logs fatal errors, because every closed live page would otherwise show as an error. To debug it, set
`TUNNEL_LOGLEVEL=info` in `.env` and run the command above again.

The dashboard's log shows job changes, each job's "What happened" lines, deliveries and what people did. The worker's
log shows what it picked up and each step of a job.

No port is opened on the host. Put a Cloudflare Access policy on the hostname for a second sign-in layer in front of
the app's own.

**Container logs and status (optional).** The `monitor` profile adds [Dozzle](https://dozzle.dev), a small read-only
viewer for container logs, status and CPU/memory, so you can see why a container failed from a phone without SSH:

```sh
docker compose --profile monitor up -d
```

Dozzle never touches the Docker socket. It talks to a `docker-socket-proxy` that only allows reading containers, info and
events, so Dozzle can't stop, start or create anything (every write is refused). Reading is still enough to download
any container's files, so the proxy and Dozzle are on networks the worker, where agents run, cannot reach; keep it
that way. Nothing is published on the host. To
reach it, add a tunnel hostname pointing at `http://logs:8080` and put the same Cloudflare Access policy on it; without
Access anyone with the URL could read job logs. Dozzle cannot show host disk usage; use a host monitor for that.

## Automatic deploy after a merge

Once set up, every merge to `main` that passes CI deploys the factory by itself, and the owner is told in Slack how it
went ("The factory was deployed: 60de6eb is running." or "The factory deploy failed: ..."). Nothing on the server
calls GitHub apart from the `git pull` that `scripts/deploy.sh` already does, and GitHub holds no login to the server.

1. CI's `deploy` job runs after the other jobs pass on `main`: on a push, or when CI is started there by hand or by the
   nightly agent update. It sends `POST /api/v1/deploy` with the commit,
   `refs/heads/main` and the time, signed with `FACTORY_DEPLOY_SECRET` (header `x-factory-signature: sha256=<hmac>`).
   Its secrets live in the GitHub environment `factory-production`, which only `main` can use.
2. Cloudflare Access lets requests to that one path through without a sign-in (a Bypass policy), because the request
   carries its own proof. The dashboard checks the signature over the exact bytes sent, that the time is within 5
   minutes and that it asks for `main`, and leaves `deploy/request.json` in its data volume. That is all it does: it
   cannot run anything on the host. Without `FACTORY_DEPLOY_SECRET` (or with one shorter than 32 characters) the
   address answers 404, and a body of more than 4 KB is refused unread. Anyone else gets "unauthorized" and nothing
   happens. The secret is 64 random hex characters that only the server and GitHub hold; a request copied within its 5
   minutes can at most deploy `main` again.
3. On the host, the systemd unit `factory-deploy.path` notices the file and starts `factory-deploy.service`, which runs
   `scripts/deploy-watch.sh`: it takes the request, runs `scripts/deploy.sh` (which pulls `main` itself, so a request
   can never deploy anything else) and leaves `deploy/result.json`. The whole output is added to
   `/var/log/factory-deploy.log`. One deploy runs at a time; merges during a deploy lead to one more deploy after it.
   The service runs as root, the same as `sudo scripts/deploy.sh` by hand, but makes its changes in the data volume as
   the dashboard's user. A deploy stopped halfway (the 2-hour limit, a restart) still leaves a failed result.
4. The dashboard's minute round posts the result to the owner in Slack and renames it `result.told.json`. If Slack
   cannot be reached, it tries again on the next round.

**Set it up once:**

1. On the server, in the install folder, put a long random secret in `deploy.env` (only the dashboard reads this file;
   the worker and the gateway never see it), then recreate the dashboard:

   ```sh
   umask 077; printf 'FACTORY_DEPLOY_SECRET=%s\n' "$(openssl rand -hex 32)" > deploy.env
   docker compose up -d factory
   ```

2. Install the watcher, as root, from the install folder with the factory running: `sudo scripts/install-deploy-watch.sh`.
3. In Cloudflare Zero Trust, under Access controls, Applications, add a **self-hosted application** for the factory's
   hostname with the path `api/v1/deploy`, and one policy with the action **Bypass** that includes **Everyone**. A
   path's own application takes precedence over the one for the whole hostname, so the rest of the factory keeps its
   usual sign-in.
4. In GitHub, under the repository's Settings, Environments, create `factory-production`, allow only the `main`
   branch, and add two environment secrets: `FACTORY_DEPLOY_URL` (`https://<factory hostname>/api/v1/deploy`) and
   `FACTORY_DEPLOY_SECRET` (the value in `deploy.env`).

Until both secrets are set, the `deploy` job only notes that the automatic deploy is not set up. To stop automatic
deploys, run `sudo systemctl disable --now factory-deploy.path`; `scripts/deploy.sh` by hand still works as before.

**Which commit runs.** `GET /api/v1/info` (signed in) answers
`{"dashboard":{"commit","startedAt"},"worker":{"commit","seenAt"}}`. The image carries the commit it was built from
(`scripts/deploy.sh` passes it as `FACTORY_COMMIT`), and the worker sends its own with each claim, so after a
dashboard-only deploy the two can differ. Slack's `status` ends with the same in one line. A commit shows as `unknown`
when the image was built without `scripts/deploy.sh`.

## Goals from the command line

`scripts/factory.mjs` starts goals from a terminal on the server, shows them with their links and replies to the
planner, so a coding agent there can do it for you. Goals are the same as those started in Slack: the design or brief
still arrives there, and approving stays in Slack and the dashboard. The command needs a token of its own:

1. In the install folder, add the token to `deploy.env` (only the dashboard reads it) and recreate the dashboard:

   ```sh
   umask 077; printf 'FACTORY_GOAL_TOKEN=%s\n' "$(openssl rand -hex 32)" >> deploy.env
   docker compose up -d factory
   ```

2. As the user who will run the command, save `~/.config/software-factory/client.json`, readable by that user only:
   `{ "url": "http://127.0.0.1:3000", "token": "<the same token>" }`.
3. Link the command onto the PATH: `ln -s "$PWD/scripts/factory.mjs" ~/.local/bin/factory`. Run `factory` for its usage.

The token can start goals, read every goal and reply to a product's planner. It cannot approve, merge, release or read
secrets. To revoke it, remove the line and recreate the dashboard.

## Automatic agent updates

`.github/workflows/update-agents.yml` runs every night at 02:47 UTC, or from the Actions tab ("Update agents", Run
workflow). It keeps Claude Code, Codex and Copilot on their newest release, which is also how new models reach the lists
in Settings:

1. `scripts/update-agents.mjs` raises the versions in the `Dockerfile` to what npm calls `latest`. Test versions are
   refused, and a version never goes down. When all are current, the run ends here.
2. The change goes to the branch `build/update-agents`, and all of CI runs on it. That includes
   `scripts/check-agents.mjs`, which starts each agent in the built image and reads its model list.
3. If CI passes, the commit goes to `main` and CI runs there, which asks for the deploy as after any merge.

If a step fails, `main` stays as it is, the run shows as failed under Actions, and the next night tries again. No real
job is run, as that needs a sign-in: a release that starts well but works badly gets through.

**To go back to an older version**, first turn the workflow off (Actions, "Update agents", "Disable workflow"), or it
raises the version again the next night. Then set the old version in the `Dockerfile` and merge that.

## Without Docker

`npm run local -- --sign-in` runs the app and worker in one process, listens on `127.0.0.1` and requires sign-in. Put
an HTTPS reverse proxy on the same host in front of it and run it as a service under a dedicated user. Restart only when
no job is running. The launcher reads the service environment, not `.env`; `FACTORY_HOST` changes the address it
binds (the image sets `0.0.0.0`).

## Settings

In `.env` for Compose, or the service environment otherwise (see `.env.example`):

- `FACTORY_PUBLIC_ORIGIN`: the exact public origin, no trailing slash.
- One complete GitHub or OIDC group. GitHub needs the numeric account ID and the callback `/auth/callback/github`
  (OIDC: `/auth/callback/oidc`). Leave unused variables unset, not empty.

- Optional: Slack alerts for job changes, off by default (`FACTORY_NOTIFY_SLACK_ENABLED=true`). They are sent by the
  Slack app set up in Settings, so there is no address or token to keep. See [notifications.md](notifications.md).

In the image, agents run as a user of their own and work in the `factory-agent` volume; `/data` is closed to them
(`docs/worker.md`). The `prepare` service sets this up before each start, and on the first start after upgrading copies
the agent sign-ins across. The originals stay in `/data/worker/home`, `repositories` and `workspaces` under `/data/worker`
are no longer used; delete them once you are sure you will not go back.

**Disk.** Each slot keeps up to 1 GB of package caches. A running job also has a copy of Flutter of about 200 MB.
"Jobs at once" in Settings decides how many slots are used.

**A branch the factory did not push** is kept in the worker, one repository for each you registered. To take it out:

```sh
docker compose exec -T worker git -C /agent/shared/kept/github/OWNER/NAME.git bundle create - BRANCH > branch.bundle
git fetch branch.bundle BRANCH:BRANCH   # in your own clone of the repository
```

Everything else is created in the data folder: `secret.key` (seals tokens, repository secrets and job variables; **back it up**) and
`session.key` (changing it signs everyone out). Tokens are entered in Settings or come from the GitHub sign-in.
Settings also has a group, "Shared by every app": the Cloudflare and Expo tokens (both required before an app can be
created), a Resend key and the App Store Connect key, key ID and issuer ID (optional, they need the Apple Developer
Program). They are sealed like the other tokens and copied to each new app repository.

**Sessions.** A sign-in ends after 7 days without use, and after 30 days at most. An open dashboard then goes to the
sign-in page. A proxy in front (such as Cloudflare Access) keeps its own, separate session length.

**Watching production.** The factory reads errors and usage with the shared Cloudflare and Expo tokens above, so there
is nothing more to paste. Without a working token nothing breaks: uptime checks still run, but errors and usage are not
read, nothing is posted about it, and the app's checklist says what is missing. Give the tokens what the checks need:

1. **Cloudflare token.** In the Cloudflare dashboard go to My Profile, API Tokens and edit the token. Next to the
   Workers, D1, R2 and DNS permissions it needs two more, both under Account: **Account Analytics: Read** and **Workers
   Observability: Read** (shown as "Workers Observability" in the list). Under Account Resources choose Include and the
   one account the apps live in, not "All accounts". The factory finds the account with `GET /accounts`, and there must
   be exactly one; the checklist item "The Cloudflare token can read errors and usage" says why if not.
2. **Expo token.** The same access token the apps build with. If the checklist says it cannot read usage, Expo's
   billing pages are for Owners and Admins, so the token may need that role. That is your call, because Admin can do
   more.

The checklist items "The Cloudflare token can read errors and usage" and "The Expo token can read usage" call each
token once, live, every time the checklist is shown. Whether a token with these permissions may call `GET /accounts`,
and whether an Expo token may read usage, has not been tried on a real account: see the unproven list in
[HANDOFF](HANDOFF.md). If a token stops working (revoked, expired, a permission removed), every check that needs it
stops quietly, the cause is logged, and the daily usage message says "Could not read" until you fix it in Settings. A
token that was never set is not reported daily. An earlier version had two separate read-only tokens; a migration
removed them, so delete them in Cloudflare and Expo if you made them.

**GitHub access.** Signing in with GitHub asks for the `repo` and `workflow` scopes and keeps that token, sealed, for
issues, branches, pull requests and releases, so no token is pasted. It reaches every repository your account can,
and agents run as the server's user: use trusted repositories only.
`workflow` lets a job that edits GitHub Actions be pushed; such a change runs in CI with that repository's secrets, so
read it before merging. Revoke at GitHub › Settings › Applications.
A token from before `workflow` was asked for still signs in and works for everything else, but cannot push files under
`.github/workflows` (a new product's repository needs that): sign out and sign in with GitHub once more. The factory
also copies shared secrets into a new repository's Actions secrets (sealed with libsodium, one put per secret) and
starts its setup workflow; GitHub refusing either says to sign in again.
The app template (`templates/app`) must be in the image: `src/server/app-template.ts` reads it when a new product is
approved, so do not exclude that folder from the build.
Approving a new product (not one for an existing repository) first checks that the Cloudflare and Expo tokens are set
and that GitHub lists `workflow` among the account token's scopes (one call to `GET /user`; a fine-grained token that
lists none is not refused). It then creates the repository, sets its playbook from `playbook/app.md`, copies the shared
secrets into its Actions secrets (`CLOUDFLARE_API_TOKEN`, `EXPO_TOKEN`, and when set `RESEND_API_KEY`,
`APP_STORE_CONNECT_KEY`, `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER`, `APP_REVIEW_CONTACT`), commits the rendered template with
`design/` in one commit, and starts `setup-staging.yml`. A failure before the commit can be approved again: the
repository is not created twice and the secrets are sent again. If the workflow cannot start, the approval stands and
the Slack message carries a warning. The Slack message gives the app name and the two bundle IDs (production and
`.staging`) to create in App Store Connect before the first phone build; secrets never appear in Slack or the audit
log, which names only the secrets. For a product with a phone app, approval also creates its Expo project with the
shared Expo token (named by the app's slug, on the token's account; an existing project of that name is used) and writes
its ID and account into `apps/mobile/app.config.ts`. The token must be allowed to create projects (a robot with the
Developer role). If Expo refuses, the approval stands, the placeholder stays, and the Slack message gives the reason and
the manual step (`npx eas-cli init`; the template README has it under "First phone build").
Before approving a product, in your Cloudflare account: enable R2 once (it is free to start, but the account may ask for
a payment method), or setup fails at the bucket step. The free plan also limits how many Workers and D1 databases an
account can hold, so setup for a later product can stop once a limit is reached; check the current limits in the
Cloudflare dashboard before adding many products. Every app also gets its web app, hosted on Cloudflare as a Worker that serves static files (`<app>-web-production`, at your account's `workers.dev` address; no custom domain is set up). Its front page names the app and finds its App Store link by asking Apple for the app by its bundle ID, so it says "coming soon" until the app is live in the UK store (`storeCountry`, changeable) and then links to the store page by itself (`repository.web`
defaults to true; a plan sets it to false to leave the web app out), and a pull request gets no web preview, because the CI workflow holds no secret. After that the factory reads each app repository's merges with the publish token and tells the Slack
owner what they did on the phone (see `docs/notifications.md`); no extra setting is needed. Saving a shared secret in Settings
afterwards copies it into every app repository too.
If GitHub gives a token that runs out (with a refresh token), both are kept sealed and the token is swapped about half
an hour before it ends, so you do not sign in again; if GitHub refuses the swap, the log says to sign in again.

**Local mode** (`FACTORY_LOCAL_MODE=1`, set by `npm run local`) trusts requests that reach loopback directly. A
request is not local if its Host is anything else or it carries `Forwarded`, `Via`, `X-Real-IP`, a Cloudflare header, a
non-loopback `X-Forwarded-For`, a differing `X-Forwarded-Host` or `X-Forwarded-Proto: https`. Never set it behind a
proxy that rewrites Host to localhost.

## Production for an app

An app made from the template reaches production only through your taps in Slack. The factory never deploys anything
itself and never holds a production secret: the app repository's own workflows do the work, with the Cloudflare and Expo
tokens you saved in Settings.

1. **Check the Slack message or `status <app>`** for what is missing. It lists eleven items (seven for a web-only product, which has no Expo or App Store items) and says which ones need you.
2. **Set up production** (once per app). When a goal is done and staging has been quiet, the factory proposes a
   release. While production is not set up the proposal has **Set up production** instead of **Release**. Tap it. The
   app's `setup-production.yml` makes the production database and storage bucket, deploys the API (and the web app) of the
   proposed version once (it has passed staging; its database changes and the live check wait for Release), and
   makes the sign-in secret itself. The app shows an unmigrated database until you tap **Release**. Production runs on `workers.dev` addresses until you buy a domain. When it
   succeeds, the same proposal is posted again with **Release**. If it fails, Slack says why; tap **Set up production** again.
3. **Release** (every time). Tap it on a proposal. The workflow checks the commit, applies add-only database changes,
   deploys, and checks that the API and web app answer. If they do not, it puts the previous version back. Slack offers
   **Restore database** only when the migrations ran and the previous version was put back (or the release did not
   deploy). Only one production step runs per app at a time. The phone moves only after that check passes: an update when only code changed, or a build
   uploaded to App Store Connect when the native part changed. A phone failure leaves the API and web live and phones on
   the last version. Restoring the database undoes everything written since the restore point, so read the offer first.
4. **App Store Connect key** (only for a phone build). In Settings, "Shared by every app", under "App Store", save the
   App Store Connect key, key ID and issuer ID. Paste the whole `.p8` file into the key box; the form turns it into
   base64 for you (a value that is already base64 is also accepted). They are copied into each app repository as the Actions secrets `APP_STORE_CONNECT_KEY`
   (the key file, base64), `APP_STORE_CONNECT_KEY_ID` and `APP_STORE_CONNECT_ISSUER`. They need the Apple Developer
   Program. Once all three are saved, the factory starts each phone app's `setup-signing.yml`, which makes the iOS
   distribution certificate and the staging and production provisioning profiles with the key and leaves them with
   Expo (a build without a terminal cannot make the first ones); approval starts it too when the key is already saved.
   It answers only Expo's yes/no questions about making or reusing signing files and stops on any other.
   Each phone build then looks up the App Store Connect app by bundle ID (`scripts/submit-profile.mjs`) so it can
   send itself to TestFlight.
   Without them a release that needs a build still deploys the API and web; Slack's message says the phone step
   was skipped, and the next release builds. Also create the app in App Store Connect first, and the Expo project if
   approval could not (see the template README, "First phone build"). Sending the app to Apple's review is the separate launch below.
5. **Nothing paid is switched on by the factory.** It uses free plans only and creates nothing that costs money. The
   Cloudflare account, the Apple Developer Program and any domain stay your decisions and your bills.

## A product with no phone app

A plan can set `repository.mobile` to false for a product that is its web app alone. The factory then only needs the
Cloudflare token to approve it (no Expo token), the repository has no `apps/mobile`, no Expo or App Store steps in its
workflows and a short README, and its front page is the product itself. Its checklist skips the Expo project, App Store
key, Expo usage and App Review items. `launch <app>` answers that it has no phone app, and the Apps page shows it as
"Web only". The choice is made when the product is approved and is kept in the database (`repositories.phone_app`).

## Finding an app's addresses

The **Apps** page (`/apps`) lists every app with its web and backend addresses for staging and production, whether
each answers right now, and a link to its Worker in Cloudflare. Staging addresses are worked out from the app's name
and your account's `workers.dev` name, which the factory reads with the shared Cloudflare token (Account Settings:
Read). Without that token the page says so and still shows the rest. The page only reads; it changes nothing.

## First App Store launch

The factory prepares the listing and sends the app to Apple's review only when you ask, and only with your tap. Apple's
review state is read by the app repository's `store-review.yml`, with the App Store Connect key the repository already
holds; the factory holds no Apple key and never calls App Store Connect. Four steps are yours:

1. **Enter the App Review contact once.** In Settings, card "App Review contact" (its own card, not among the tokens), save it with the four
   boxes for first name, last name, phone (with country code) and email. Apple requires it. It is copied into each app repository as the
   Actions secret `APP_REVIEW_CONTACT`, is never shown here again or put in the repository, and the checklist item "App
   Review contact given" is done once all four fields are filled and the repository has the secret (if it is missing, save
   the contact again and it is copied). Settings shows it as "Saved", with no last characters. The email in it is also
   shown on the app's support page, so use an address you're happy to publish. The other three fields are not published.
2. **Type `launch <app>` in Slack when the app is ready.** The factory plans the launch (privacy and support pages, the
   store listing, screenshots, a reviewer account with sample data when the app has sign-in, and two separate security
   audits). Approve the plan like any other. The pages are served by the app's API, at `/privacy` and `/support`.
3. **Fill in App Privacy once.** Apple takes these answers only in App Store Connect, never through an API. The
   launch job writes a draft (`apps/mobile/store/app-privacy.md`); the first Submit offer links to it and to App Store
   Connect. Copy the answers over once.
4. **Set a paid price before you tap Submit, if the app is not free.** The factory sets the price to Free only, and only
   when the app has no price yet. A paid price needs your Paid Apps agreement, bank and tax details with Apple.

After a release the factory offers **Submit to Apple** in Slack, with the store name, the age rating the answers lead
to and "Price: Free". To change the name or rating, reply in that thread; the reply becomes a goal and the offer comes
again after its release. Tapping Submit starts the workflow, which sets a fresh six-digit sign-in code for Apple's
reviewer on the production API (never shown in Slack), pushes the listing, sends the newest processed build to review
and leaves a marker. The code is deleted when a check sees the review end. About once an hour while a review is pending
the factory starts a check (a failed start is retried after 10 minutes, and starts that fail for a day in a row end the
submission); a check that cannot read Apple's state is tried again an hour later and ends the submission after 6 in a row;
a run that leaves no marker for 2 hours fails the submission, 6 hourly waits for Apple to process a build end with a
message, and checking stops after 14 days in review. If a check reads the end of the review but cannot remove the
reviewer's sign-in code, the message says so; the code stops working after 10 wrong tries. A build release that finds a
submission still with Apple says it was not sent, and a store listing with no screenshots is not offered.
Slack tells you when Apple takes the app, approves it, rejects it (with a link to the reason) or cancels it. A
later release that makes a new store build goes to review by itself once an approval exists: your Release tap was the
consent. An update release needs no review. Apps that never ran `launch` are never sent to Apple.

An app's repository refuses the automatic release setting: a production release always needs your tap.

## Back up

The database is in WAL mode: **never copy `factory.sqlite` alone**. Use SQLite's backup, which also checks integrity and
refuses to overwrite:

```sh
node scripts/backup.mjs /absolute/path/to/factory.sqlite /absolute/path/to/new-backup.sqlite
```

Keep `secret.key` with the backup; without it stored tokens, repository secrets and job variables cannot be read. Test a restore on another
machine before you need it. Run one instance, and no network filesystem. The host is a single point of failure.
