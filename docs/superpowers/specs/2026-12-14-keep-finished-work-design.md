# Finished work is never redone

Status: built on 14 December 2026, not yet released.

## Why

Three jobs finished, then could not be pushed because GitHub refused the saved sign-in. The only way forward in the
factory was to run the agent again and pay for the same work twice.

## The rule

| What happened | What you press | What happens |
|---|---|---|
| Push or pull request failed | Try delivery again | The saved commits are sent. No agent runs. |
| You want changes | Send back | The agent starts from its earlier commits and applies your feedback. |
| Job failed or was stopped | Retry | The agent carries on from whatever was saved. |

- A job whose finished work never arrived is only ever sent again: Retry after a redelivery that could not run
  redelivers, without an agent.
- Work refused for holding a secret is not sent again or built on. Sending it back starts over.
- Saved work that the pull request's branch has moved away from, or that cannot be read, stops the job with the
  reason.
- **Start over** is a tick box on Send back and Retry, off by default. A pull request already open stays.
- If saved work should be there and is not, the job fails and says so. Nothing is done again unasked.
- A refused sign-in says to sign in again instead of showing Git's message.

## How

- Each slot's branch is already copied to the factory's kept repository before the slot is wiped. The next attempt
  fetches it through the factory's mirror, and counts the commits since the default branch as its own, so they are
  checked and delivered.
- With an open pull request, saved work is used only if it contains everything on the pull request.
- `job_next_attempt` records what the person asked for (`redeliver` or `start_over`).
- Trying delivery again never merges by itself: what the agent was unsure about belongs to the earlier attempt.

## Left out

- Saved branches are never cleaned up beyond what already happens.
- A provider that has hit its usage limit also holds back its redeliveries until the limit resets.
