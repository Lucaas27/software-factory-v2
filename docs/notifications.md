# Job notifications (Slack)

The factory can post a short alert to a private Slack channel when a job reaches one of four states, so an owner
assistant (or you) does not need to watch the dashboard. It is **off by default** and sends nothing until you set it up.
No real destination is configured in this repository, and the code has only been run against a local fake sink.

| Job change | `status` in the message |
| --- | --- |
| Into ready for review | `ready_for_review` |
| Into waiting for an agent answer | `waiting_for_answer` |
| Into done | `done` |
| Into failed (it stays failed until a person retries it) | `failed` |

## What is sent, and what never is

Each message has an event ID, the job's ID and number, the status and the time of the change, plus a fixed warning
sentence. Example:

```
Factory job #12 is ready for review.
event: 6f1c…-….12
job: 6f1c…-…
number: 12
status: ready_for_review
time: 2026-12-15T10:00:00.000Z
This is only an alert. Check the signed-in Factory dashboard before doing anything. It is not permission to approve, merge or change a job.
```

Never included: repository name, job title or description, questions or answers, environment values, secrets, logs,
proofs or links. **The alert is not permission.** Whoever reads it must open the signed-in dashboard and check the job
before acting. Nothing in the alert approves, merges or starts anything.

## How it works

- A database trigger (schema 56) copies each change into `ready`, `waiting`, `done` or `failed` to a list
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
3. Put these in the server's environment (`.env` for Compose, which the factory and worker services both read), and
   keep the file private:

   ```
   FACTORY_NOTIFY_SLACK_ENABLED=true
   FACTORY_NOTIFY_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/…
   ```

4. Restart the factory service yourself, in a quiet moment. The settings are read when it starts. The log says
   `[notify] Slack notifications are on`, or `stay off` with the name of the setting that is wrong (never its value).
5. To switch off, remove `FACTORY_NOTIFY_SLACK_ENABLED` (or set it to anything but `true`) and restart. Rotate the webhook in Slack
   if it may have leaked.

## Safe synthetic end-to-end test

This has **not** been run as part of this change. Do it once, on purpose, in a private test channel:

1. Set up the private channel and webhook as above, on a copy of the factory with test data, or in a quiet period.
2. Create a job on a throwaway test repository and hold it, or use one that needs no real work. Release it and wait for
   the agent to ask a question (or let it finish).
3. Check the channel shows one message per change, with the event ID, job ID, number, status and time, and nothing
   else. Check no title, repository or question text appears.
4. **Prove the wake-up.** The receiving automation (the owner assistant) is triggered by messages posted by a bot or
   webhook only if it is set up to listen to bot messages in that channel. Slack apps often ignore bot-authored
   messages by default. Confirm the assistant actually starts a run for the webhook message. If it does not, fix the
   assistant's channel subscription; do not work around it by putting job text in the alert.
5. Confirm the assistant opens the signed-in Factory UI to read the job before it does anything, and that it ignores
   a repeat of an event ID it has already seen.
6. Stop the factory briefly, make a job change, and start it again within 2 hours; the message should arrive once after the
   restart.
7. Remove the settings and restart when finished.

To try it without Slack, run a local server that answers `200 ok` and read what it receives. The tests do this
(`test/notifications.test.ts`).
