# Alerts carry ids and status only, and are not permission

Recorded 1970-01-01 by the software factory, job `3ba7b7a0-3968-443e-99e3-763c897e2398`. Narrow exception added by the job "Add short summaries and job links to Slack alerts".

## Context

Alerts go to an outside service (Slack).

## Decision

Messages hold event id, job id and number, status, time and a link to the job on FACTORY_PUBLIC_ORIGIN (https only; no link if it is not a plain https origin). One exception: an optional Slack summary (one line, at most 120 characters) that a person typed on purpose in the New job form, labelled as visible in Slack. It goes only in a Slack plain_text block field (never in the markup-read fallback text), previews are off, and it is never made from the title, brief, questions, logs or proof. Never repository, title, other user text, questions, environment, logs or proof. The receiver rechecks the signed-in dashboard.

## Consequences

Do not add other job content to alerts, and never fill the summary from existing text. Jobs with no summary still get their alert and link. Alerts are sent only by the Slack chat's bot, as a direct message to its owner, and only when FACTORY_NOTIFY_SLACK_ENABLED is true; the bot token is never logged.
