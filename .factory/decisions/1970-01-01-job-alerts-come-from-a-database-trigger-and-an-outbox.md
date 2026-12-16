# Job alerts come from a database trigger and an outbox

Recorded 1970-01-01 by the software factory, job `3ba7b7a0-3968-443e-99e3-763c897e2398`.

## Context

Owners want alerts when a job needs a look, without watching the dashboard.

## Decision

A trigger on job_events (schema 57) copies each change into ready, waiting, done or failed into notification_outbox in the same transaction. A sender in claim maintenance posts due rows with bounded retry. Event id is job id plus event sequence.

## Consequences

Any code path that records a job event is covered. New alert states mean changing the trigger in a new migration. Delivery is at least once.
