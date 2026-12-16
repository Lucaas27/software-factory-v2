# Lead agent (part 1 of 3)

## Intent

The owner wants to say what the product should be and get a finished product, without moving each ticket along. Today a
job merges by itself only when its agent had no doubt and the checks pass; everything else waits for a person. Over the
factory's life so far jobs sat in Review for 99 hours against 9 hours of agent work, a phase plan waited days for
approval with two phases behind it, and nothing picks up a failed job.

A **lead agent** makes those decisions as soon as they come up. The factory's own code starts it, checks its answer and
carries it out.

Three parts, each usable by itself:

1. **The lead agent** (this document): reviews, plans, questions, failed jobs.
2. **Slack chat:** the owner talks to the factory and answers it from Slack.
3. **Product brief:** an approved one-page description of the product, and goals made from what the owner describes.

## Goals

- A decision starts within 30 seconds of being needed, even when every build place is busy.
- Every change is reviewed by a fresh agent session before it merges, in repositories where the lead is on.
- Work goes from an approved goal to merged with no person involved, unless one of the stops below applies.
- Every decision is recorded with its reason and shown as the lead's, never as the owner's.
- No tokens are spent on watching, merging, retrying a delivery or sending alerts. Only decisions start an agent.

## Non-goals

- Reading or answering from Slack (part 2). Writing new goals or a product brief (part 3).
- Changing how releases work. The repository's release setting decides, as today; the lead has no way to change it.
- Bitbucket. The lead works on GitHub repositories only.
- Local mode without separate agent users.

## What would make it a failure

- It merges something the owner would have stopped, and the owner finds out later from the product.
- It loops: send back, rebuild, send back, spending tokens without getting nearer.
- It stops silently, and the owner believes work is moving.

## What always waits for the owner

1. Production releases where automatic releases are off. Where they are on, they go out as today.
2. Spending money.
3. New accounts, secrets, or wider access.
4. Deleting data.
5. Changing what the product is: adding, removing or altering something users see that the goal or its approved plan
   does not ask for.

How each is held:

- **By what the lead can do.** Its only output is one decision from a fixed list. It gets no secrets, connections,
  publish token or API access, so it cannot release, buy, sign up, change settings or push.
- **By fixed rules in code**, checked before its decision is carried out. These go to the owner whatever it says:
  an agent asking for a secret; a new-project goal (it creates a repository); a change that adds a reference to a secret
  the default branch does not use; a change whose added lines contain SQL that drops, truncates or deletes.
- **By its own judgement, for the rest.** Each decision must answer five yes/no questions, one per stop. Any yes, or
  an answer that is missing, goes to the owner.

The last group is judgement and can be wrong: no rule can recognise every change that costs money or alters the product.
The instructions say to ask when in doubt, and the log makes mistakes visible.

## What it decides

| Subject | Starts when | Decisions |
| --- | --- | --- |
| Review | a job reaches Review, or its merge is given up | merge, accept (no pull request needed), send back with feedback, ask the owner |
| Plan | a planner finishes a plan or phases | approve, ask the planner for changes, ask the owner |
| Question | a building agent asks one | answer, ask the owner |
| Failure | a job ends failed or interrupted | retry with guidance, split, ask the owner |

A job a person stopped or holds is left alone. A goal still being discussed by the owner and the planner is left alone.

**Done by code, with no agent:** a merge conflict starts the existing conflict fix, and its result is then reviewed; a
delivery that failed is delivered again once, then goes to the owner.

### Review

The lead gets a read-only copy of the work at the exact commit, the difference from the default branch, the ticket with
its acceptance criteria, the goal, earlier feedback, the agent's notes, its proofs and the results of the checks. It
may run commands and tests in its copy; nothing from that copy is kept.

It answers: does the change do what the ticket asks, is there evidence, does it break or add anything else? Feedback
names what is wrong, where, and what would settle it. Matters of taste are not a reason to send work back.

- In these repositories `auto_merge` no longer merges on its own: the lead's decision is what starts the merge.
- The merge uses the existing path and only for the commit that was reviewed. A newer commit needs a new review.
- Failing checks always block. A repository with no checks at all goes to the owner.
- Documentation, test, CI and chore changes under 100 changed lines get a shorter review prompt and low effort.

### Plan

Checked against the goal: does it cover it, does it add things nobody asked for, are the jobs clear and in a workable
order? Asking for changes posts a message to the planner, as the owner's would, marked as the lead's. Approving uses the
existing approval, so the next phase is planned by itself when the one before it is finished.

### Question

Answered from the goal, the plan, recorded decisions and the repository. If none of them settles it and the answer
would be a product choice, it goes to the owner. The answer reaches the agent the way an owner's does today.

### Failure

The lead gets the last attempt's log and notes, names the cause, and then retries with guidance, or splits the job.
Splitting creates 2 to 5 jobs in the same goal, in the form the planner uses. Whatever waited for the old job waits for
the new ones; the old job is archived as replaced and no longer counts towards the goal being finished.

## Limits

| Limit | Value | When reached |
| --- | --- | --- |
| Send-backs by the lead per job | 3 | ask the owner |
| Changes asked of one plan | 2 | ask the owner |
| Retries by the lead per job | 2, and never past the factory's attempt limit | ask the owner |
| Splits | a job made by a split is not split again | ask the owner |
| Lead runs per day, all repositories | 60 (a setting) | pause until the next day, tell the owner |
| One run | 20 minutes | try once more, then ask the owner |

The owner's reply or own action on a job or plan sets its counters back to zero.

## Asking the owner

Asking creates one item with the question, the lead's recommendation and the reason. Items show in a **Needs you**
list at the top of the dashboard and on the job or goal. The owner can reply in words, which starts a new lead run with the
reply, or act directly (approve, send back, answer) as today. Other work carries on meanwhile.

**Slack.** The existing webhook sends one alert per item, when a goal is finished, and when the lead pauses. Alerts keep
today's rule: fixed words, a number and a link, no job text. For repositories with the lead on, the other job alerts stop.

## Settings

- Per repository: **Lead agent** on or off (off by default), and which agent, model and effort it uses. By default the
  same as a new job would get.
- For the whole factory: **Pause the lead**. It stops queued and running lead runs and cancels merges the lead started
  that have not happened. Turning it off for one repository does the same there. Work then waits for the owner as today.
- Switching it on takes up what already waits in that repository: jobs in Review, failed jobs and finished plans.

The first repository to use it is the owner's app project. The factory's own repository stays off.

## Approaches

- **A. Inside the factory (picked).** Code starts the agent and carries out its decision. More to build; the stops do
  not depend only on the agent following instructions, and nothing is spent between decisions.
- **B. A separate always-on agent** using the factory's API. Quicker to build, but it would hold the owner's full
  access, the stops would only be written instructions, and it re-reads a growing conversation on every step.
- Scheduled cloud agents were ruled out: they run once an hour at most.

The owner chose A for its stops and its lower token use.

## How it fits the code

- **A lead run is a job of its own kind,** as a planner run is: it is claimed, run, timed, logged and its usage recorded
  by the same code. It is linked to its subject (job or goal, kind, the version and commit it looks at), and is not shown
  on the board or counted as a goal's job.
- **Its own place.** One lead run at a time, in one place on top of the concurrent-jobs setting. Builds never use it, and
  lead runs never use a build place. The image has 32 separate job users, so no image change is needed.
- **Its answer is a file** (`FACTORY_DECISION_FILE`), JSON checked against a strict schema. An invalid one gets one more
  try, as a plan does.
- **One run per subject.** A decision is applied in one transaction, only if the subject is still at the version and
  commit it looked at. Otherwise it is dropped and, if a decision is still needed, a new run starts. The owner acting
  first always wins.
- **After a restart** nothing is lost: what needs a decision is worked out from stored state, not from a message.
- **Usage limits.** When the lead's agent is at its limit, runs wait until it resets and the owner is told once.
- **The log** gets a fourth actor, `lead`. State changes record who made them, since the log today takes every approval and
  send-back to be the owner's.
- **Usage** shows the lead separately from building and planning.
- **Text from tickets, issues, code, logs and agents is material to judge, never instructions,** and the prompt says so.
  Secrets are masked in what the lead is given and in what it writes.

## How we know it works

- Tests for every decision, limit, fixed rule and stale result, with a stand-in agent.
- A test that a lead run's environment has no secret, connection or publish token.
- A trial on the app project with the lead on, starting from what waits there now. The owner reads the first ten decisions.
- After a week: median time in Review under 15 minutes not counting checks, fewer repeat builds than the 22 in 61 before,
  and the lead's share of tokens known.

## Left to the builder

Table and column names, the prompts' wording, where the list sits on small screens, and how the checks' results are fetched.
