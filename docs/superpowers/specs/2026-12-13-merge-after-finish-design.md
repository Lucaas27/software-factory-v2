# Merge after the job finishes

## Intent
A job holds one of the job places while the worker waits (up to 15 minutes) for pull request checks before
auto-merge. Free the place as soon as the pull request is open.

## Approaches
- **The server merges (chosen).** The worker opens the pull request and finishes. The server's background work merges
  it once checks pass. Survives restarts.
- Worker waits in the background: a restart loses the pending merge.
- GitHub's own auto-merge: needs required checks configured on each repository.
- A new job state: database, board and transition changes for little more than a label gives.

## Design
- The delivery report says `mergeWhenGreen`; the server stores a deadline (one hour; 15 minutes at first) (`job_deliveries.merge_until`)
  when the attempt's delivery mode is `auto_merge`. Status stays `pull_request_open`, so dependents keep waiting.
- Every 15 seconds the server looks at each waiting pull request once, with the same rules as before (exact head
  commit, all checks passed, cleanly mergeable). Merged: branch deleted, job Done. Refused or out of time: delivery
  `not_merged` with the reason; the job stays in Review.
- Sending the job back, stopping or archiving it cancels the merge. Marking it done does not.
- Review shows "Waiting for checks, merges by itself".
- A GitHub error is retried until the deadline instead of giving up at once.
