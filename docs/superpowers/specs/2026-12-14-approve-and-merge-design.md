# Approve and merge

Status: built on 14 December 2026, not yet released.

## Why

"Approve and mark done" never merged the pull request. A job held back from merging by itself, for instance because the
agent was unsure, was marked done while its pull request stayed open.

## What it does

A job in Review with an open GitHub pull request shows **Approve and merge** instead.

| Checks | What happens |
|---|---|
| Passed | Merged within seconds, and the job is done |
| Still running | Merged once they pass; the job stays in Review until then |
| Failed, or the branch conflicts | Nothing is merged and the card says why |

- It applies in every delivery mode: pressing the button is the approval.
- It uses the same merge loop and safety checks as auto-merge: the exact delivered commit, squash, one hour of waiting.
- A repository with no checks at all is merged once the delivery is five minutes old.
- Sending the job back or stopping it cancels the merge, as before.
- While a merge is waiting the card says so instead of offering approval. If it is given up, the job shows the reason
  in Review, coming back there if it had been marked done.
- Jobs without a pull request keep "Approve and mark done".
