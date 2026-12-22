# The worker

The worker is the part that runs an AI agent on a job. It polls the control plane for a job, prepares a Git worktree,
runs the agent CLI (Claude Code, Codex or Copilot), checks the result, optionally pushes a branch and opens a pull
request, and reports back. Code: `src/workers/execution.ts` (the run), `local.ts` (the worker),
`isolation.ts` (environment and Git checks), `src/agents/runner.ts` (the CLI runners), `scripts/local.mjs` (entry point).

**Agents have their own user in the container image.** Their processes, checks, sign-in commands, every Git command on a
checkout and every read or write of a job's files run as `agent` (`src/agents/agent-user.ts`), which cannot open
`/data` (database, keys, worker credential) or the factory processes' environment. The factory keeps its own copy of
each repository, uses publishing tokens only there, and pushes from it. `scripts/check-isolation.mjs` checks this in
the built image, and CI runs it. An agent can always use and read what its own job was given.

**Each job that runs at once has a slot** (`src/agents/slots.ts`, `src/workers/slot.ts`): a user `agent1` to `agent32`
with a folder under `/agent/slots` and copies of repositories that no other slot can open, so one job cannot read
another's files, variables or processes. After each job, and when the worker starts, the slot is cleaned:

1. Everything its user runs is stopped, detached processes included.
2. The job's branch is copied to the factory (`/agent/shared/kept`), with work it did not commit in a commit named
   `chore: keep uncommitted work`. The Source page reads it from there, so a branch appears when its job ends.
3. A Codex or Claude sign-in the CLI refreshed is copied back; a job only ever works with a copy.
4. Its temporary files and everything else in the folder are removed. A slot that cannot be cleaned takes no more jobs,
   and the worker log says why.

A job gets its own copy of Flutter, made when it is claimed: the parts it only reads (the Dart SDK, engine files and
Flutter's history) are links to the image's, so it is about 200 MB and takes about a second.

Kept between jobs: the package caches (`.npm`, `.pub-cache`, `.cache`), which are cleared
once they pass 1 GB. **Known limits:** a job can change what is in them, and a later job in the same slot uses it. A
job can also write a sign-in file that looks newer than yours for the same account; if an agent stops being signed in,
sign in again in Settings. Codex allows each refresh token one use, so a refresh during one job can sign out another
that is running at the same time.

`agent` still keeps the sign-ins made in Settings, and no slot can open its folder. Without `FACTORY_AGENT_USER` (local
mode, or no container) there is no separation:

**A worker is not a sandbox.** The agent runs as the worker's user. In local mode that is also the user that runs the
server, so a job can read the data folder and its `secret.key`. Use trusted repositories only; for anything else use a
dedicated account and restrict network access.

## How it runs

`npm run local` starts a worker inside the server process. It registers itself, keeps its credential in
`.factory-data/worker/worker.credential` and clones or fetches a repository when it claims a job from it. It uses
separate, empty HOME folders for each agent, the checker and Git. If it stops on an error the launcher restarts it after
five seconds. There are no remote workers: one server, one worker, as many jobs at once as Settings allows.

## What happens to a job

1. **Claim.** The worker asks for a job it can serve. The claim is a lease with a generation number; heartbeats keep it
   alive and a stale worker's reports are refused. A job that is held, waiting on dependencies, or for a provider that
   is paused or signed out is not offered.
2. **Prepare.** A worktree `workspaceRoot/J-G` on branch `<type>/<slug>-<id8>` (plus `-G` from the second attempt). The
   agent gets an explicit environment only: no `SSH_AUTH_SOCK`, GitHub or cloud credentials, publishing tokens or
   other agents' keys. At start the worker refuses a HOME that holds logins, or a repository Git config with
   credentials, URL rewrites, proxies or hooks, and checks again before every run.
3. **Run.** The prompt is the playbook (`playbook/default.md`, plus the repository's `.factory/playbook.md` and any
   playbook set in the dashboard), the repository's decisions and notes, and the task. The agent talks back through
   files whose paths are in environment variables (below).
4. **Check.** The verifier (if configured) and the repository's quality gates run. A failing gate resumes the agent's
   session with the output, up to two fixes, then the job fails. Output of the last run is kept as the proof
   `checks.txt`.
5. **Deliver.** By the repository's mode: `manual` leaves the branch, `open_pr` pushes it and opens a pull request,
   `auto_merge` opens the pull request and the worker is finished, so the job holds no place while checks run. The
   server then looks every 15 seconds, for up to an hour, and squash-merges when every check on the exact head
   commit has passed and GitHub says it is cleanly mergeable; the job is then `done`. Otherwise it stays in Review
   with the reason. A conflicting pull request is given up on at once, and work the agent
   was unsure about is never merged by itself. Sending it back, stopping or archiving it cancels the merge. Bitbucket pull requests are never
   merged. A failed push never loses work: the job is `ready` and the handoff says what happened.
6. **Report.** You can stop a job at any point before this: its place is free at once, the agent is stopped at the
   next heartbeat and its branch is kept on the worker.
   A report that could not reach the dashboard (it is restarting) is sent again while the lease lasts.
   The job goes to Review. If the lease expires first, the attempt is `interrupted` and is never retried
   automatically; confirm the old worker has stopped before retrying.
   An agent that runs longer than 30 minutes is stopped. The job then goes back to the queue by itself and carries on
   from the saved work, after a minute so that work is saved first, and from then on it has 60 minutes. If the attempt before it was cut short too, the job
   fails instead.

**Sent-back jobs.** While the earlier attempt's pull request is neither merged nor closed, the next attempt starts from
its branch, adds commits and pushes to the same pull request, which again merges by itself in `auto_merge` mode. If the
branch is gone it starts from the default branch.

## Files shared with the agent

All live next to the worktree in `workspaceRoot/J-G.factory/`, never inside it.

| Variable | Purpose |
| --- | --- |
| `FACTORY_PROGRESS_FILE` | One plain sentence per line. Shown in the job's "What happened", job variable and repository secret values hidden. |
| `FACTORY_SECRETS_FILE` | Variables the agent needs, one `NAME: why` per line (up to 5; registered repositories only). The job waits as for a question; what the person adds is saved as repository secrets and the same session resumes with it set. Counts towards the three questions. |
| `FACTORY_QUESTION_FILE` | A question for the person. The job goes to `waiting`; the answer arrives with a heartbeat and the same session resumes. The agent must ask, with two or three answers to pick from, when a choice people would notice is left open, and decide the rest itself. At most three questions per attempt; waits 12 hours. |
| `FACTORY_REVIEW_FILE` | A doubt someone should settle before the merge; shown in Review as "Agent unsure", and keeps the work from merging by itself. |
| `FACTORY_UNCHECKED_FILE` | What nobody can check in the workspace, such as a real phone; shown in Review as "Could not be checked here". It does not hold up a merge. |
| `FACTORY_OUTCOME_FILE` | What the agent did outside the repository, such as setting up a cloud service. With no commit, the job goes to Review with this report instead of failing. |
| `FACTORY_PROOF_DIR` | Evidence files (png, jpg, txt, log, md; ≤10 per attempt; images ≤1 MB). |
| `FACTORY_DECISIONS_FILE` | Up to five decisions (title, context, decision, consequences). Written to `.factory/decisions/` in the branch and to the Reference page. |
| `FACTORY_PLAN_FILE` | Planner jobs only: the JSON plan. |
| `FACTORY_DESIGN_DIR` | Designing planners only: the design pack (flat `name.html`, `name.md`, `name.json`, and `shots/name.png`). |
| `FACTORY_DESIGN_VERSIONS` | Designing planners only: earlier versions to start from, read-only, as `v<N>/`. |
| `FACTORY_DECISION_FILE` | Lead agent runs only: the JSON decision. |

## Commits and pull requests

`node scripts/local.mjs --worker` runs only the worker (the dashboard is at `FACTORY_API_URL`) and `--web` only the
dashboard; with neither, one process runs both. A worker that gets a stop signal drains: it takes no new job, finishes
the running one and exits; a second signal stops it at once.

The commit author and committer come from Settings › Commit author (one name and email, read for each job). Without
it, the configuration's `commitIdentity` applies, and in the container image the `GIT_AUTHOR_*` and `GIT_COMMITTER_*`
variables.

A `commit-msg` hook in `<workspaceRoot>/.factory-hooks` strips co-author, "generated by" and session lines and rejects
messages that are not Conventional Commits; the worker re-checks every new commit afterwards, because an agent can skip
hooks. Publishing tokens (the GitHub sign-in token or the Bitbucket token from Settings) reach
only the single `git push`, through an askpass helper, never an agent. 

## Planner jobs

A goal's planner job gets the playbook and a planning prompt instead of the task prompt. The agent reads the
repository and writes a JSON plan (`src/goals/plan.ts` validates it; an invalid plan gets one more try): a summary and
either 1–30 jobs (title, description, change type, acceptance criteria, dependencies by position, issues covered) or
2–8 phases for work too big for one plan. Planner jobs are never verified, never run gates and deliver nothing. The
lease carries the goal chat (last 40 messages), imported issues, and for new projects an empty local repository with
no remote (local worker only; the server creates the GitHub repository when the plan is approved).

A product plan with a design (`brief` and `phases`) marks its first phase `"sampleApp": true`: the real app with sample
data, built from the approved design. `designProblem` refuses a design plan without it, with it on another phase, or,
for a new product, without a repository. The design rules in the prompt name the pack folder (`FACTORY_DESIGN_DIR`),
the page rules the factory checks, 5 to 7 screens and at most three questions. `playbook/design.md` holds the house
style, the hard rules, the checklist and the self-review the designing planner follows.

A designing planner's lease has `plan.design` (`new` or `existing`). It gets the design playbook instead of the job
playbook (for an existing repository, followed by that repository's own instructions, `.factory/playbook.md` and
Reference notes), and may ask up to three questions in one message. The lease also carries the newest stored version and, when
the person's latest message names one (`v2`), that version too, without screenshots; the worker writes them read-only
under `FACTORY_DESIGN_VERSIONS`. After the run the worker checks the plan with `designProblem` and the pack with the
same checks as the server (`src/goals/design-pack.ts`), and sends the planner back once with every problem it found,
the plan's and each file's, within the plan's one extra try. A new product needs a pack; an existing repository without one is planned as a plain product. The
worker then sends each file to `POST /workers/design` before the plan; a refused file fails the job, so the person is
never shown half a design. The folders are removed afterwards. The server keeps the files staged and makes them version
N when the plan arrives; if the pack still fails there, the plan is kept, no version is made and the job's activity says
"The design pack was refused."

## Lead agent runs

A decision of the lead agent is a job row of its own kind (`jobs.lead`), linked from `lead_runs`. The worker claims these
in a lane of their own, one at a time, with the last agent user (slot 32), so a decision never waits for a build place
and takes none. "Jobs at once" therefore goes up to 31.

The lease carries the kind (`review`, `plan`, `question`, `failure`), the material the server collected and, for a
review, the commit to check out. It carries no secrets, connections or publishing token, and nothing is verified,
delivered or kept. The agent's only output is the JSON file named in `FACTORY_DECISION_FILE`, checked against
`src/lead/decision.ts`; an invalid one gets one more try, and both tries share 20 minutes.

A review's material also names the attempt's screenshot proofs: at most 8, `after-<screen>.png` shots first, each at
most 1 MB, and only names that are plain file names. The run keeps only which proofs they are; the server reads their
bytes into the lease when a worker claims it, and names a proof that is gone as a picture not shown. The worker writes
them to `images/` in the folder the lead starts in and removes them however the run ends; if it cannot write them, it
says so and the lead reviews without them. The prompt tells the lead to compare each `after-<screen>.png` (or
`<screen>.png`) with `design/shots/<screen>.png` as the default branch has it (`git show origin/HEAD:…` into its own
folder, since the pull request could change its own copy), where that exists, and to send the job back for a visible
difference the goal did not ask for, or for a change under `design/` the goal did not ask for.

## Agents

- **Claude** runs with `--permission-mode auto` and `CLAUDE_CONFIG_DIR=<agent HOME>/.claude`. Sign in with
  `npm run local -- login claude` or a token in Settings › Tokens. `stream-json` output reports the 5-hour and 7-day
  usage.
- **Codex** runs in its own sandbox with the network on and `CODEX_HOME=<agent HOME>/.codex`. Sign in from Settings
  (device code; the ChatGPT account must allow it). Usage is read through `codex app-server` every five minutes.
- **Copilot** may use every tool, each action screened by a second model; no sandbox. Sign in from Settings.
- A tool that must write outside the workspace (an SDK cache) fails in Codex's read-only sandbox: list such folders in
  `FACTORY_AGENT_WRITABLE_DIRS` (absolute, colon-separated). Keep the list short.
- A run that fails says why on the job ("The job failed: Agent process failed (exit 1…): <the agent's own error>"), one
  line with secrets and control characters removed (`src/agents/failure.ts`).
- A run stopped by a usage limit is queued again from the start and the provider is paused until the reset time (30
  minutes when none is given). Token and cost numbers come from each CLI's own output (Claude both, Codex tokens,
  Copilot none).
- The worker offers only agents whose CLI is on `PATH` and signed in, checking every ten seconds.

## Connections

A job on a repository with a tool ticked on a connection reaches it at `FACTORY_GATEWAY_URL` with a pass for that
attempt, never the service's token; the pass is masked in notes and reports. Ticked tools are called without asking.

- **Claude:** `mcp.json` next to its other files (readable by the agent's user only), run with `--mcp-config <file>
  --strict-mcp-config --allowedTools mcp__<name>`: only the factory's servers, whatever the repository or account has
  set up.
- **Copilot:** the same file, added with `--additional-mcp-config @<file>` and `--allow-tool=<name>`.
- **Codex:** `mcp_servers.<name>` settings on the command line; the pass is in `FACTORY_GATEWAY_PASS`, kept out of the
  commands it runs.

Copilot and Codex are not told to ignore other servers; in the image their home folders hold only the sign-in.
Planner jobs and conflict fixes get no connections. The gateway lists and passes on only the ticked tools, refuses
past 500 calls in an attempt or 8 at once, and refuses an answer over 8 MB. When a server has ended a job's session the
job is told, and opens another.
A job that only asks for information writes the answer to `FACTORY_OUTCOME_FILE`, so it goes to Review instead of
failing for having changed nothing; an agent that could not get the answer leaves the file alone and the job fails.

## Merge conflicts

When a person asks for a job's conflicts to be fixed, the claim carries `conflict`. The worker starts from the job's
branch, merges the default branch, lets the agent resolve the marked files, runs the gates and pushes to the same
branch without force. It never auto-merges such a result; the job returns to Review. If markers remain, a file cannot be
marked (binary, renamed, deleted on one side), a check fails or delivery is off, nothing is pushed and the reason is
shown.

## Review and hand-off

For manual delivery, find the workspace and branch in the job's handoff, review the changes, and commit and push
yourself. Keep the workspace and shared Git metadata. Agent output is not logged by the worker; the dashboard shows job
state, notes and proofs, not logs.

## Secrets kept by the factory

A repository secret or job variable can be given to the agent (the default) or kept by the factory. A kept value never
reaches the job. The job gets a stand-in with the same prefix, length and kind of characters, and its tools are sent
through a proxy in the gateway service (port 3101, inside the Compose network only), which puts the real value back on
calls to the sites named for that secret: in headers, including basic authentication, and in request bodies only when
ticked. A stand-in sent anywhere else stays a useless string. Answers that repeat the real value get the stand-in.

The job trusts a certificate the factory made for itself; the proxy opens encrypted traffic only for the named sites
and passes everything else through. Each use is listed with the job's connection calls: secret, method and site. If the
gateway is down, the calls fail; the real value is never handed out instead.

A job is not given a kept secret whose site is where its own agent sends its model traffic (an OpenAI key in a Codex
job, for example), and says so.

Tested: `wrangler`, the Supabase CLI and curl, and a command run by Claude Code and by Codex. Not tested: Copilot.

In a job that holds a stand-in, HTTPS goes through the proxy, which carries port 443 to public addresses only, and no
WebSocket to a named site. A tool that needs another port or a private address over HTTPS will not work in that job.

It cannot protect:

- values that are not sent as they are over HTTP: database passwords, signing keys, request signing (such as AWS);
- against misuse during a job: an agent can use what it was given access to, but cannot take the value away;
- against a service that repeats only part of what it was sent: only the whole value is replaced in answers;
- a value that request bodies may carry, from an agent that sets out to store it at the service and read it back changed.

It needs sign-in switched on and agents running as their own user, as in the Compose production setup.

The lead agent's CLI starts in an empty folder beside its checkout, not in it. Coding CLIs load settings, hooks and
instruction files from the folder they start in, and the checkout is the work being judged: a pull request could
otherwise run a hook that writes the lead's decision. Keep it that way for any new provider.
