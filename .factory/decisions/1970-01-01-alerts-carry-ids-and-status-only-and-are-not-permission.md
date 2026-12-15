# Alerts carry ids and status only, and are not permission

Recorded 1970-01-01 by the software factory, job `3ba7b7a0-3968-443e-99e3-763c897e2398`.

## Context

Alerts go to an outside service.

## Decision

Messages hold event id, job id and number, status and time. Never repository, title, user text, questions, environment, logs or proof. The receiver rechecks the signed-in dashboard.

## Consequences

Do not add job content to alerts. Slack webhook comes only from FACTORY_NOTIFY_SLACK_WEBHOOK_URL, host hooks.slack.com only, no redirects, never logged.
