# Slack

There are two separate things:

- **The Slack chat**, set up in Settings: the factory messages you when something needs you, and you answer from Slack.
  It is described first.
- **Job alerts**, set up in the environment: one-way messages to a channel through a webhook. They are described under
  [Job notifications](#job-notifications-slack).

## Talking to the factory from Slack

Open **Settings → Slack** and follow the four steps there: create the app from the link (its permissions are filled
in), install it, paste its two tokens, and save your Slack member ID. **Send a test message** tries both tokens.

The factory opens the connection to Slack itself (Socket Mode), so it needs no address Slack can reach. It works behind
a tunnel or a login page unchanged.

- Each thing that waits for you arrives as a direct message from the app: what the lead agent asks, and what an agent
  asks where there is no lead or the lead is paused. When it has been dealt with, here or in the dashboard, the message
  says so. Once the job is done, the message shrinks to one line.
- **Reply in the message's thread** to answer. A reply to an agent's question goes to that agent; a reply to the lead
  guides the lead.
- Something that touches a release, spending, an account or secret, deleting data or what the product is has an
  **Allow** button, which asks you to confirm. Only the button lets it through. A reply never does, whatever it says.
- To start a new product, write `product new: what it should do and look like`. The planner may ask up to three
  questions first. Then a design arrives: "Design v1 for <name> is ready: brief, 5 screens, 4 goals. Open on your
  phone → <link>", with the start of the brief, the goals and an **Approve** button. The link opens the mockups behind
  the dashboard's sign-in. Reply in its thread to change it: each reply gives the next version and a new message, and
  only the newest one can be approved. An older message keeps its link while the goal is a draft, and loses it once
  the goal is approved or cancelled.
- **Approve** on a new product's design asks you to confirm ("This creates the repository and starts the first goal."),
  then creates a public repository with the lead switched on and delivery set to merge by itself, commits the design to
  `design/` and starts the first goal: "Approved. Created <owner>/<name> with the design in design/. 4 goals; the first
  is being planned now." The stored design is then deleted, so the message keeps no link to it. If GitHub refuses, the
  reply says why and nothing is approved; tap Approve again to carry on. A second tap while the first is still
  at work is answered "This is already being approved." and does nothing. When the planner's pages were refused, the
  message has no Approve and says the design is missing: reply in its thread to have it designed again.
- If the planner cannot finish a design (its job failed, was stopped or was cut off), you get "I couldn't finish the
  design for <name>. Reply here to have it tried again." A reply in its thread sends your words to the planner and
  queues it again; each new failure brings a new message.
- When goal 1 of a new product (the real app with sample data) is built, a message asks you to look at it: "Goal 1 of <product> is
  built: <title>. Check it matches the design, then tap Looks right to start the next goal. Reply here with what is
  wrong to have it fixed." It lists the newest pull requests of goal 1 (at most 10), not the design, which is gone by
  then. Goal 2 starts only when you tap **Looks right** ("Thanks. The next goal starts now."). A reply in its thread
  sets a goal to fix what you wrote instead ("I've set a goal to fix that. I'll ask again when it's done."), and once
  that fix is done a new message asks again. Looks right on an older message of the same goal still counts, once.
- For a repository you have, write `product <repository>: what it should do and look like`. A repository with screens
  gets a design as above, and approving it commits the design to `design/` on the default branch ("Approved. The
  design is in design/ on main, the default branch. 4 goals; the first is being planned now."). If GitHub refuses the
  commit, for example to a protected branch, the reply says "GitHub refused the commit to main, so nothing was
  approved." with GitHub's reason, and nothing changes. Its goals build on the repository as it is: there is no
  sample-data goal 1 and no **Looks right** wait, which are for new products only. Any other repository gets a
  text brief with an **Approve** button. Reply in its thread to have it written again. A repository called `new` is reached by its full name, `product owner/new: …`.
- You are also told, with nothing to answer, when a goal is finished, when the lead agent has used up its runs for the
  day and when its agent has reached a usage limit.
- Outside a thread, `status` lists what waits for you and what is running, `pause` stops the lead agent and `resume` starts it again.
- Secret values are never taken from Slack. A request for one links you to the dashboard.

Only the saved member ID is obeyed, and only in the direct message with the app. Anyone who can use that Slack account
can answer for you, including pressing Allow. The messages contain the question and, for a stop, the lines of code that
caused it, so they are as private as that Slack workspace.

## What a merge did on the phone (Slack)

Each app repository (one started from the app template) is watched every minute, where the Slack chat is set up and a
GitHub sign-in is saved. After a merge to its default branch, its staging workflow leaves one marker comment on the
commit. The factory reads it and messages you in the same direct message, once per commit and oldest first:

- "Update on your phone within minutes." with a **Preview** link, or "A new TestFlight build is coming; Apple
  processing takes a while." for a native change, or "Staging is up to date. Nothing changed on your phone."
- "Staging failed: <reason>. Your phone stays on the last good version." when the run failed.
- "No staging result for this change. ..." when a commit has no marker after 75 minutes (the staging workflow stops
  at 60). A commit younger than that with no marker waits, and the commits after it wait behind it.

Only a comment written by `github-actions[bot]` (an account of type Bot) counts: anyone can comment on a public repository, so a marker from a
person is ignored. The commit title and the failure reason are shown as plain text (nothing in them can mention
anyone or make a link), the title cut at 200 characters; only the preview link is markup, and only an `https` one.
A message Slack refuses for a reason that may pass (a busy or unreachable Slack) is tried again next minute and does
not hold up other repositories. One Slack will never accept (`invalid_blocks`, `invalid_blocks_format`, `msg_too_long`, `invalid_arguments`) is
logged and dropped, so that release is not announced. A repository's own history starts at its first commit after the one GitHub makes when it is created, so the
template commit and everything after it are announced, each once.

Saving a shared secret in Settings also puts the ones that are set into every app repository's Actions secrets, so a
key entered after a product exists reaches it. If a repository refuses, the save still stands and the response names
the repository and the reason, never a value.

## Releasing to production (Slack)

When a goal is done and staging has been quiet, the factory posts "<App> v<version> is ready for production." with the
changes (the first ten, then "and N more"), the database change, and a link to the commit. The title and notes are
plain text; only the link is markup. If staging has moved on, the message says "Staging has newer commits; Release
still sends this one." The buttons:

- **Release** starts the app's `release.yml` for exactly that commit and version. A second tap, or a tap on a proposal
  that was declined or replaced by a newer one, starts nothing and says so. Only one production step runs per app at a
  time: while a release or restore of that app runs (or its setup is starting, or a store run is out), Release, Restore
  database and Submit to Apple answer "Another production step or App Store check is still running for <app>. Try again
  in a few minutes." and start nothing. No new proposal is made
  while a release of the app runs. If GitHub does not start it, the proposal
  is put back and the message says so.
- **Set up production** replaces Release while production is not set up. It starts `setup-production.yml` on the
  proposal's own commit (the one that passed staging), once: it creates the production Worker, database and bucket and
  puts that version up, with no database changes and no live check. Its confirm says: "This creates the production
  Worker, database and bucket, once, and puts up the proposed version. Tap Release after it to run its database
  changes and make it live." When setup succeeds the same proposal is posted again with Release.
- **Not yet** declines the proposal; the next goal brings a new one.
- **Restore database** (offered after a failed release whose migrations ran) starts `restore-database.yml` with the
  restore point stored from that release's own marker, never from anything typed or clicked. It is offered only when
  the previous version was put back or nothing was deployed; it is not offered when the rollback failed and the new
  code may still be live. The offer is withdrawn (its message shows "This no longer waits for you.") as soon as a
  newer release of the app is tapped, and a restore is refused after a later release was tapped, because it would
  also undo that release's database changes.

The production watcher (`src/server/production-watch.ts`, in the minute release round) reads each `factory-production`
marker, from the Actions bot only, on the commit the tap recorded. These are all the production messages, as they read:

- **The proposal:** "<App> v<version> is ready for production." with the changes, the database change and a link to the
  commit, and the buttons above. While production is not set up it carries **Set up production** instead of **Release**.
- **Release went live:** "v1.2.0 is live." and what phones get ("Phones get it as an update within minutes." or
  "Uploaded to App Store Connect."). If the API and web app are live but the phone step failed, it still says "is live",
  adds the marker's reason (the phones stay on the last version) and counts as released. The phone is never rolled back:
  it ships only after the live check passes.
- **Release failed its live check:** "v1.2.0 failed its live check, so the previous version was put back. The database
  was not restored." This is about the API and web app only; the phone had not been touched yet.
- **Release failed and could not be put back:** "v1.2.0 failed, and production could not be put back to the previous
  version. Check GitHub now." It links to the repository's Actions page.
- **Release failed before deploying:** "v1.2.0 did not go out. Nothing changed in production." When the migration step
  had started, it says instead "v1.2.0 did not go out. The database migrations ran (or partly ran); a restore is offered
  next." (the last part only when a restore is offered).
- **The restore offer** ("Restore database", its own message, ref `<release id>:restore`): only when the marker carried
  a restore point (migrations ran) and the previous version was put back or nothing was deployed. It says it would undo
  everything written since that time, in UTC.
- **The launch command:** `launch <app>` in a direct message makes a goal "First App Store launch" with fixed launch
  rules for its planner; the plan comes to Slack for approval like any plan. It is refused for a repository that did not
  start from the app template and while another launch goal of the app is open.
- **The Submit to Apple offer** (kind `store`, ref the submission id; the Slack loop posts it from the stored offer,
  like the proposal): after a release that went well, once the app's launch goal has finished (before the release was
  proposed), when the app has no approved submission yet or its latest was rejected, cancelled or lost. It shows the
  name, the age rating the listing's answers lead to ("about": Apple decides) with the answers that raise it, "Price:
  Free" (for a paid app, set the price in App Store Connect before tapping), the screenshot count, and on the first
  offer the App Privacy step with links. The offer is a Slack item like Release and Restore: it is posted again until it
  is dealt with, a new offer replaces one nobody tapped, and an untapped offer is never sent without a tap. **Submit to
  Apple** starts `store-review.yml` (`action: submit`) once, refused while a production step runs (a store run in flight
  counts as one, so a Release or Restore tap waits for it, and no store run is started while another production step
  runs); **Not now** declines. A reply in its thread becomes a goal "Store listing: ...". After an approval, a release
  with a new store build is sent by itself and Slack says "Sent v1.2.0's new build to Apple's review." (a reply to it
  gets "nothing to answer"). An update release does nothing. A release that finds a submission still with Apple says
  "v1.3.0 was not sent to Apple: v1.2.0 is still with Apple. The next release after Apple decides will be offered.", and
  says so once for each submission it is blocked by, not on every release; a listing with no screenshots says "The store
  listing has no screenshots yet, so nothing was offered."
- **Apple's review** (one message per step, each told once): "Apple has v1.2.0 for review." when the review starts,
  "Apple approved v1.2.0. It is going live on the App Store now.", "Apple rejected v1.2.0. Apple's reason is in App
  Store Connect (link). Reply here with what to change and I'll set a goal." (Apple's API gives the state but not the
  reason, so the reason is read in App Store Connect), "v1.2.0 was taken out of Apple's review in App Store Connect.",
  and "Still in Apple's review after 14 days. I've stopped checking." Two failures are told too: "Sending to Apple
  failed: <reason>" (also when no result arrives for more than 2 hours), and "Apple has not finished processing the
  build after 6 failed hourly checks in a row" (a send that could not be started also counts as one). When a failed send
  left the reviewer code set, the first message adds "The reviewer sign-in code is still set on the API; the next send
  replaces it." For a row Apple already has, a run that never reports ends the follow-up with "Following Apple's review
  stopped for v1.2.0: The check stopped before it reported. Look in App Store Connect." Both stop messages of a row that
  reached review (this one and the day-long one below) add the same reviewer-code line, because no later check removes
  the code; a row still waiting for a build has no code yet, so it gets none. A check that cannot read the state is
  tried again an hour later; after 6 in a row it says "Apple's review state could not be read 6 times in a row. Look in
  App Store Connect." When a check reads the end of the review but cannot remove the reviewer's sign-in code, the
  approved, rejected or cancelled message ends with "The reviewer sign-in code could not be removed from the app; it
  stops working after 10 wrong tries." Once the send is with Apple, a check that cannot be started for a day in a row
  ends the follow-up with "Following Apple's review stopped for v1.2.0: Couldn't start the check on GitHub for a day.
  Look in App Store Connect." A first reply to a rejection makes a goal; a second reply while that goal is not finished
  (a stuck one too) gets "A fix for this rejection is already under way: goal <goal id>" and makes nothing; cancel that
  goal for a new reply to start a new one. A reply to an approved or "submitted" message gets "nothing to answer". Slack
  text read from the repository is escaped and cut at 120 characters.
- **The restore result:** "The database is restored." with "The database is back to <time>.", or "The database restore
  failed." with the reason.
- **The setup failure:** "Setting up production failed." with the reason and "Tap Set up production again to retry."
  A successful setup posts nothing of its own: the proposal is posted again with Release.
- **No result:** 75 minutes after the tap (setup start, restore start) with no marker, the step is marked failed and
  the message says "No result from the <workflow> workflow; check it on GitHub." (`setup`, `release` or
  `restore-database`). A release with no result is titled "A release has no result." A marker that arrives after that is
  ignored: the item is no longer open.
- **The checklist:** `status <app>` in a direct message (the app is matched by repository name, any case) answers
  "<app>: what it still needs before production" and one line per item: Done, Needs you, Factory or Failed, then the
  item and a short reason (up to 400 characters, so the Settings link in a detail is kept). The same eleven items are in
  the dashboard's Setup card.

A result is posted first and recorded after, so a post Slack refuses is retried next round and nothing is told twice.
A failed GitHub release (tag) is logged and never undoes "released". When GitHub did not start a workflow, or a
settled message lost its buttons, the proposal's message row is cleared so it is posted again with buttons.

Only the saved owner's clicks count, each once. The buttons use the GitHub sign-in token; nothing secret is sent to
Slack, and the audit log names the app, version and action only.

## Production uptime (Slack)

Every minute the factory checks each app whose production setup is done and whose API address is known
(`src/server/production-uptime.ts`, in the release round; it needs only the Slack owner and bot token, not GitHub).
`GET <api>/health` must answer 200 with `{"ok":true}`; for a web app `GET <web>/` must answer 200. Each check times out
after 10 seconds and a redirect is a failure. Two failures in a row mean down. Both messages go to the owner's direct
message:

- **Down:** the summary is "Production is down." and the message reads "<app> production is down. The API has not
  answered for 2 minutes: <reason>." ("The web app" for the web address). The reason is "status <code>", "timed out" or
  "could not connect", for example "status 503". "status 200" means `/health` answered without `{"ok":true}`.
- **Back:** the summary is "Production is back." and the message reads "<app> production is back. The API answers again
  after <N> minutes." ("after 1 minute" for one; "The web app answers again" for the web address).

The message is posted first and recorded after. A post Slack refuses is tried again next minute; "back" is only sent when
"down" was; a recovery after a "down" that never went out is silent. The state is in the database, so a restart in the
middle of an outage neither repeats "down" nor loses "back".

## New kinds of production error (Slack)

Every 15 minutes the factory reads each production app's Workers Logs through Cloudflare's telemetry API
(`src/server/production-errors.ts` and `src/releases/cloudflare-read.ts`, in the release round; it needs the Slack owner
and bot token and the factory-only `cloudflare_read` token, not GitHub). Without the read token the step is skipped.
The error and usage steps each run on their own, started by the minute round but not awaited, and a step that is still
running is skipped by the next round, so a slow Cloudflare or Expo never delays the uptime check.
One query per app counts the error events of the app's four Workers (`<slug>-api-production`, `<slug>-web-production`
and the two staging ones) by Worker and message, from the stored cursor (on the first run, from the setup time, at most 24
hours back) to two minutes ago, which leaves room for Cloudflare's ingestion lag. An event is an error when its level is
`error` or the invocation ended in an exception.

A **kind** is the Worker plus the message with UUIDs, hex runs of 8 or more characters and digits replaced by `#`, cut to
200 characters, so "user 12 not found" and "user 40 not found" are one kind. A phone report (the API's `/errors` line)
is shown as "Phone: <message>". The `/errors` route has no login (the phone has no secret to hold), so anyone who knows
an app's API address can add a line of plain text to the owner's Slack. It is bounded: at most 200 characters and 5 lines
in a message, 8 KB a request, 30 a minute per isolate, and one message per app per 15 minutes. It is never markup.

- **Production:** a kind this repository has not seen before is told in one message per app per check. The summary is
  "New errors in production." and the message reads "New errors in <app> production." then up to 5 lines "<sample> —
  <count> times (API)" (or "(web)"; "1 time" for one), then "and N more kinds." ("and 1 more kind."). Log text is plain
  text on one line, cut at 200 characters, never markup. The same kind is never told again.
- **Staging:** kinds are only recorded. A staging kind first seen less than 60 minutes ago keeps a release proposal
  waiting, without a message (the quiet rule).
- **Retries:** the cursor moves only after the kinds are recorded and the Slack post succeeded; a refused post is tried
  again at the next 15-minute check from the same point. A message Slack will never take (for example `invalid_blocks`) is
  logged once, its kinds are let go and the cursor moves on.
- **Cloudflare refusing** (token revoked, a 429, a 5xx): every error check waits (5 minutes, or the 429's `Retry-After`),
  the cause is logged once an hour, and nothing is posted. A fixed token carries on from the stored cursor.

## Free limits running out (Slack)

Once a day, at the first release round after 01:00 UTC (`src/server/usage-check.ts`, in the release round; it needs the
Slack owner and bot token, not GitHub), the factory reads how much of each free limit is used and warns before it is
reached. Which day ran is stored in the database, so a restart never asks twice. It reads:

- **Cloudflare** (the `cloudflare_read` token; each dataset has its own small GraphQL query, so one that fails costs only
  its own metrics): Workers requests, D1 rows read and written (yesterday,
  full UTC day), D1 and R2 storage (the highest reading of yesterday and today: a peak, not a GB-month average, which is what R2 bills) and R2 Class A and B operations (this month so
  far). Limits apply to the whole account, so the message names the 3 apps using the most; a Worker, bucket or database
  that is no app's counts as "other".
- **Resend** (no key needed): the newest `resend-quota` line each production API logged yesterday (00:00 to 00:00 UTC),
  read through Workers Logs. That line's daily count is yesterday's total ("Resend emails yesterday") and its monthly
  count is the running total. When yesterday has no line at all, the last 7 days are read for the monthly count only. A
  count from an earlier day or month is not used.
- **Expo** (the `expo_read` token): update users and builds of the billing period. Without the token this is skipped;
  with it, an answer that cannot be read is told as "Could not read: Expo usage."

A metric warns once when it reaches 70% and once more at 90% for its period (per day, per month; a level that stays,
like storage, per month). R2 also warns at 50%, because R2 bills past its free amount instead of refusing. One message a
day holds every metric that warns. The summary is "An app is nearing a free limit." and each metric is one line, as the
code builds it:

> <metric> is at <percent>% of the free limit (<used> of <limit> a day|a month). Most of it: <app> <share>%, ... At the
> limit: <what happens>. Upgrade: <what it costs> (prices checked <date>, <link>).

For R2 the line starts "R2 charges past its free amount, so this one can cost money. " The line ends with "Nothing has
been changed. Tell me if you want to upgrade." The message has no buttons, and the factory never upgrades anything.
Prices carry the date they were checked and come from `src/releases/free-limits.ts`. Storage readings are a peak, not
GB-months: R2 bills by the monthly average, so the percent can read higher than the bill. Each D1 database also has its own
500 MB limit on the free plan (10 GB on Workers Paid; checked against the D1 limits page on 2026-12-18), so a database
warns for itself, as "D1 database size of <app>", next to the account's 5 GB total, once a month per level. A refused
Slack post records nothing and is asked again at the next minute's round, up to 3 tries the same day, after which the day
is let go and the next day tells what is still true.

**Could not read.** What failed is listed on one line: "Could not read: <metric>, <metric>." For example when the
Cloudflare token is missing or refused, a GraphQL field is wrong, or Expo's answer is not understood. When nothing else
warns, the summary is "Usage could not be fully read." and that line is the whole message. It repeats every day while the
token stays broken, because each day's check reads again and lists what it still cannot read. An Expo token that was
never set is not listed (the checklist item says so), and neither is a Cloudflare token that was never set: with no
Cloudflare read token nothing is read or posted for Cloudflare or Resend. A token that is set but fails is listed.

## Job notifications (Slack)

The factory can post a short alert to a private Slack channel when a job reaches one of five points, so an owner
assistant (or you) does not need to watch the dashboard. It is **off by default** and sends nothing until you set it up.
No real destination is configured in this repository.

| Job change | `status` in the message |
| --- | --- |
| Into ready for review | `ready_for_review` |
| Into waiting for an agent answer | `waiting_for_answer` |
| Into done | `done` |
| A planner finished and its plan waits for approval | `plan_ready_for_approval` |
| Into failed (it stays failed until a person retries it) | `failed` |

In a repository with the lead agent on, those alerts stop (they come back while the lead is paused). Instead there is
one when a job or a plan needs you (`needs_you_job`, `needs_you_plan`), when a goal is finished (`goal_finished`), when
the lead has used up its runs for the day (`lead_paused`) and when its agent has reached a usage limit (`lead_limit`).
They follow the same rules: fixed words, a link, no job text.

## What is sent, and what never is

Each message has the job's ID and number, the status, the time of the change, an event ID, a link to the job and a
fixed warning sentence. If a person typed a **Slack summary** for the job, it is added too. The message is sent as
Slack blocks. This is what a person reads, in order (the `Open job` link is the only part Slack reads as markup):

```
Factory job #12 is ready for review.
Summary: Dark mode for settings
<https://factory.example.com/work#job-6f1c…-…|Open job>
event: 6f1c…-….12
job: 6f1c…-…
number: 12
status: ready_for_review
time: 2026-12-15T10:00:00.000Z
This is only an alert. Sign in to Factory and check the job before doing anything. It is not permission to approve, merge or change a job.
```

The message is sent with link previews switched off (`unfurl_links` and `unfurl_media` are `false`), so Slack does not
fetch the page or show anything from it.

**The Slack summary.** The New job form has an optional field labelled "Slack summary (optional, visible in Slack)".
It is one line, at most 120 characters, with no line breaks or hidden characters. It is the only job text that can
leave Factory, and only because someone wrote it for that. It is never made from the title, description, an agent's
question, a log or a proof, and it is not filled in for jobs made before this field existed. Those jobs still get their
alert and link, with no summary line. It cannot be changed after the job is made.

The summary is sent as typed, in a Slack `plain_text` block field (with emoji codes switched off). Slack does not read
that kind of field for mentions, links, commands or formatting, so `<!channel>`, `<@user>`, `<https://x|y>`, `*bold*`,
a web address and a bare name like `example.com` all stay plain text. The phone notification and any text-only view
use the top-level `text` field, which Slack does read as markup, so it holds only fixed words and the job number:
`Factory job #12 is ready for review.` The summary is never put in it. The tests send hostile summaries to a local fake
sink and check this. How Slack itself draws the block has not been checked against real Slack.

**The link.** It is `<FACTORY_PUBLIC_ORIGIN>/work#job-<job id>`. `FACTORY_PUBLIC_ORIGIN` is the dashboard's own address,
already set for sign-in. Only a plain `https://` origin is accepted (no login, path, query or fragment). If it is
missing or not accepted, the alert is still sent with no link, and the log says so (never the address of the webhook).
The link needs the same sign-in as the dashboard, so it shows nothing to someone who is not signed in.

Never included: repository name, job title or description, questions or answers, environment values, secrets, logs or
proofs. **The alert is not permission.** Whoever reads it must open the signed-in dashboard and check the job before
acting. Nothing in the alert approves, merges or starts anything.

## How it works

- A database trigger (schema 57) copies each change into `ready`, `waiting`, `done` or `failed` to a list
  (`notification_outbox`) in the same transaction as the change, wherever in the code it is made. The source is the
  job event history, not the dashboard stream.
- The event ID is `<job id>.<event sequence>`. A change is listed once. A later, genuine change (for example the same job
  waiting again after another question) has a new sequence and so a new ID.
- While switched on, the server posts due items every 5 seconds, oldest first, outside the job paths. A slow or
  failing Slack never holds up a job.
- Failures that may pass (network error, timeout, 408, 429, 5xx) are retried with a growing wait (30 s, doubling, up
  to 15 min), at most 6 tries. 429 `Retry-After` is respected. Other answers (including any redirect) are given up
  on at once. Every try is counted before it is made, so a crash cannot cause endless tries. The list is on disk, so
  retries carry on after a restart.
- A change older than 2 hours is skipped rather than sent late, so switching the feature on does not announce old
  history. Finished rows are deleted after 7 days.
- Delivery is at least once. If Slack accepted a message but the answer was lost, the retry posts it again with the
  **same event ID**. The receiver should ignore an event ID it has already handled.
- The address is read from the environment only. It is not stored in the database, not shown in Settings, and never
  logged. Only `https://hooks.slack.com/services/...` is accepted (no other host, port or login in the address), and
  redirects are not followed.

## Set up a private channel

1. Create a private Slack channel only the owner (and the receiving bot or automation) can see.
2. In Slack, create an app, turn on Incoming Webhooks and add a webhook for that channel.
3. Put the two settings in `notify.env`, next to `compose.yaml`. Do **not** put them in `.env`. Every service reads
   `.env`, including the worker whose agents run your jobs, while only the dashboard service (`factory`) reads
   `notify.env`. The file is ignored by Git and left out of the image. Keep it private (`chmod 600 notify.env`):

   ```
   FACTORY_NOTIFY_SLACK_ENABLED=true
   FACTORY_NOTIFY_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/…
   ```

   Agents never see it: the worker and gateway containers do not read the file, the launcher drops any
   `FACTORY_NOTIFY_SLACK_*` value from worker and gateway processes, and agent commands get only a short fixed list of
   variables (`PATH`, `HOME` and their own sign-in folder). Tests check this with a dummy value
   (`test/notify-isolation.test.ts`). They read `compose.yaml`; they do not start Docker.
4. Restart the factory service yourself, in a quiet moment (`docker compose up -d factory`). The settings are read when
   it starts. The log says `[notify] Slack notifications are on`, or `stay off` with the name of the setting that is
   wrong (never its value).
5. To switch off, delete `notify.env` or set `FACTORY_NOTIFY_SLACK_ENABLED` to anything but `true`, and restart. Rotate
   the webhook in Slack if it may have leaked.

**Without Compose (one process, `npm run local`).** The dashboard and the worker share one process, so the address is
visible to the process but still not to agents, because agent commands get the fixed variable list above. If you want
full separation, run the dashboard and worker apart (`--web` and `--worker`); the worker drops the settings. If you
cannot guarantee either, leave Slack alerts off in local mode.

## Safe synthetic end-to-end test

Alerts have been delivered to a real private channel. **A webhook message did not wake the assistant that read them**,
even with the assistant mentioned in it (tried 16 December 2026 with a ChatGPT agent: a person's mention was answered
in 13 seconds, the webhook's was picked up by the assistant's own 30-minute check). Do not rely on an alert to start
work at once; the lead agent exists so that nothing has to. To check a new channel, do this once, on purpose:

1. Set up the private channel and webhook as above, on a copy of the factory with test data, or in a quiet period.
2. Create a job on a throwaway test repository and hold it, or use one that needs no real work. Release it and wait for
   the agent to ask a question (or let it finish).
3. Check the channel shows one message per change, with the event ID, job ID, number, status, time, the Open job link
   and the summary (if you typed one), and nothing else. Check no title, repository or question text appears, and that
   Slack shows no link preview. Tap Open job and check it asks you to sign in.
4. **Prove the wake-up.** The receiving automation (the owner assistant) is triggered by messages posted by a bot or
   webhook only if it is set up to listen to bot messages in that channel. Slack apps often ignore bot-authored
   messages by default. Confirm the assistant actually starts a run for the webhook message. If it does not, fix the
   assistant's channel subscription; do not work around it by putting job text in the alert.
5. Confirm the assistant opens the signed-in Factory UI to read the job before it does anything, and that it ignores
   a repeat of an event ID it has already seen.
6. Test a restart. The dashboard cannot be stopped and still record a job change, so do it the other way round. Set
   the webhook path to a wrong one (Slack answers with an error), restart, and make one job change. The log shows the
   try failing and being retried. Then put the right address back and restart within 2 hours. The message should arrive
   once, with the same event ID as before.
7. Remove the settings and restart when finished.

To try it without Slack, run a local server that answers `200 ok` and read what it receives. The tests do this
(`test/notifications.test.ts`).
