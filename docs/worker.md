# POSIX worker

The worker runs one job at a time on Linux or another supported POSIX system;
native Windows is unsupported. Real provider CLIs and deployment remain
unverified.

**Use trusted repositories and verifiers only.** A worker, container or Git
worktree is not a sandbox: same-UID processes can access worker files,
credentials and the network. Use a dedicated, minimally privileged account,
restrict egress and never expose publishing credentials to the worker.

## 1. Prepare

Install Node.js 24.14.1, Git, the chosen agent CLI and a verifier. Run them
under a dedicated worker account. The worker does not clone or fetch: prepare
a trusted local checkout and a separate workspace directory first.

Create separate, protected directories for the credential, temporary files,
each configured provider HOME and the verifier HOME. The worker does not
create them. Keep the configuration readable by the worker but not writable
by it or agent processes.

**Isolation checks.** Agents start with an explicit environment only: the
worker's own variables (`SSH_AUTH_SOCK`, `GITHUB_TOKEN`, cloud credentials,
publishing tokens and other providers' keys) are never passed on. At start the
worker also refuses to run when an agent or verifier HOME is the account's real
home or holds logins (`.ssh`, `.aws`, `.config/gh`, `.netrc`, `.npmrc`,
`.gitconfig`, `.docker/config.json` and similar), or when a configured
repository's Git config carries credentials (a credential helper, a token in a
remote URL, URL rewrites, proxies). Agents can write that config, so the
worker checks it again before every agent starts and fails the job instead of
running. This keeps ambient logins away; it is not a sandbox. Network access
and same-user files are still reachable, so keep using a dedicated account.

## What the agent may do

Claude runs with `--permission-mode auto`: it edits files and runs commands without asking, and Claude Code screens
each action and blocks risky ones. This applies to every worker. It is not a sandbox: the agent runs as the worker's
user, which in local mode is also the server's, so use trusted repositories only.

## Resolving conflicts

When a person asks for a job's conflicts to be fixed, the claim carries `conflict` (the branch and pull request). The
worker starts from that branch, merges the default branch into it, and has the agent resolve the marked files. It then
commits the merge, runs the repository's checks and pushes to the same branch, without force. It never merges such a
result automatically: the job returns to Review.

Nothing is pushed, and the job returns to Review with the reason, when markers are left, a file cannot be marked
(binary, renamed or deleted on one side), a check fails or delivery is off. A worker older than this does not read
`conflict` and would do the task again as a new pull request, so upgrade workers with the server.

## Local worker (no config file, no enrolment)

`npm run local` runs a worker inside the launcher. It registers itself in the local database, keeps its credential in
`.factory-data/worker/worker.credential` (mode 0600), and uses separate empty HOME folders for each agent, the checker
and Git. Repositories are not listed anywhere: when a job is claimed, the server's description of its repository
(provider, owner, name, default branch, checked against a strict pattern) is cloned into
`.factory-data/worker/repositories/` or fetched, and the job starts from the newest commit of that branch. The check
after each run passes when the agent left commits or uncommitted changes. If the worker stops after an error, the
launcher restarts it after five seconds. The configuration file below is for a worker on another machine.

An agent is used when its CLI is on PATH and it is signed in. For Claude that is a token in the environment or the
Claude token in Settings › Tokens; `npm run local -- login claude` runs `claude setup-token` as you and saves the
token it prints. (A browser login inside the factory's own HOME does not work on macOS, where Claude keeps logins in
the real home folder's Keychain.) For Codex, `npm run local -- login codex` runs `codex login` with only PATH, HOME
and CODEX_HOME set, so the login file lands in `.factory-data/worker/home/codex`. The worker also asks
`claude auth status` / `codex login status`. With no agent ready it waits and checks again every ten seconds.

Every worker, not only the local one, now runs Claude with `CLAUDE_CONFIG_DIR=<agent HOME>/.claude` and Codex with
`CODEX_HOME=<agent HOME>/.codex`. These are the CLIs' defaults for that HOME, made explicit because on macOS Claude keys
its Keychain entry to the configuration folder, which keeps the factory's sign-in apart from yours.

## 2. Configure

Create an operator-managed JSON file. Use an HTTPS origin trusted by the
worker, the registered repository ID and a full lowercase base commit present
in the checkout. All filesystem paths must be absolute.

```json
{
  "apiUrl": "https://factory.example.com",
  "credentialFile": "/var/lib/factory-worker/worker.credential",
  "environment": {
    "path": "/usr/local/bin:/usr/bin:/bin",
    "tempDirectory": "/var/lib/factory-worker/tmp"
  },
  "commitIdentity": { "name": "Factory", "email": "factory@example.com" },
  "repositories": [{
    "repositoryId": "11111111-1111-4111-8111-111111111111",
    "repositoryPath": "/srv/factory/repositories/project",
    "workspaceRoot": "/srv/factory/workspaces",
    "baseCommit": "0123456789abcdef0123456789abcdef01234567"
  }],
  "runners": {
    "codex": {
      "executable": "/usr/local/bin/codex",
      "args": [],
      "home": "/var/lib/factory-worker/home-codex",
      "timeoutMs": 240000,
      "maxOutputBytes": 10485760
    }
  },
  "verification": {
    "executable": "/usr/local/bin/factory-verify",
    "args": ["--workspace", "{workspace}", "--base", "{baseCommit}"],
    "home": "/var/lib/factory-worker/home-verifier",
    "timeoutMs": 120000,
    "maxOutputBytes": 1048576
  }
}
```

Configure at least one runner, limited to the providers enrolled for this
worker. Keep each runner and verifier HOME separate and initially empty.
Update the checkout and base commit deliberately; job-provided paths are not
trusted.

Supply provider credentials through the matching environment variables:
`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`; `OPENAI_API_KEY` or
`CODEX_API_KEY`; or `COPILOT_GITHUB_TOKEN`. Do not put credentials in the
configuration, command arguments or logs.

The verifier must be a real executable. Its arguments support `{workspace}`,
`{repositoryId}`, `{jobId}`, `{provider}` and `{baseCommit}`. A successful
exit marks the job ready; it does not guarantee a meaningful test.

`commitIdentity` is optional. It sets the author and committer of the agent's
commits; use an identity that is not tied to an AI tool.

**Commit rules.** At start the worker writes a `commit-msg` hook into
`<workspaceRoot>/.factory-hooks` and gives agents `core.hooksPath` through
environment variables. The hook removes co-author, "generated by" and session
lines, and rejects messages that are not Conventional Commits, so the agent can
fix them at once. After the run the worker checks every new commit again
(`--no-verify` skips hooks) and fails the job if one breaks the rules.

**Opening pull requests.** When the policy for a repository is `open_pr`,
the worker, not the agent, commits any loose work with the pull request title,
pushes the job branch with `git push` and opens a pull request through the
provider API. Give the worker process the credential for each provider it
should publish to, as environment variables:
`FACTORY_GITHUB_PUBLISH_TOKEN` (a token that can push and open pull requests)
and `FACTORY_BITBUCKET_PUBLISH_TOKEN` (a repository access token). Agents never
receive them: they get only their own provider variables. The token reaches
only the one `git push`, through a Git askpass helper written next to the
hooks, never in arguments. Before pushing, the worker refuses a repository
whose own Git config sets URL rewrites, credential helpers, proxies, SSH or
askpass commands, or includes, because the agent can write that file. A failed
push or pull request never loses work: the job is still `ready` and the
dashboard handoff says what happened. Without a token the worker says so and
leaves the branch for you to push.

## 3. Enroll and run locally

After the control plane is available, enroll with a single-use token on stdin:

```sh
umask 077
read -r -s -p "Single-use worker token: " _worker_enrollment_token
printf '\n'
printf '%s\n' "$_worker_enrollment_token" |
  node scripts/worker.mjs enroll --config /etc/factory-worker/config.json
unset _worker_enrollment_token
```

This uses Bash's silent `read`; a secret manager can pipe the token instead.
Never put it in arguments, shell history or an exported environment variable.
The credential is created once with mode `0600`; it cannot overwrite an
existing file. If enrollment is ambiguous, investigate and issue a new token
instead of retrying the old one. To replace a credential, revoke the old
worker, remove the old credential file and enroll a new worker.

Start polling:

```sh
node scripts/worker.mjs run --config /etc/factory-worker/config.json
```

Empty-queue polling backs off from one to 30 seconds by default. `SIGINT` and
`SIGTERM` stop new claims and request process cleanup. The worker logs job IDs
and status, not agent or verifier output; the dashboard shows job state, not
agent logs. Heartbeat or report ambiguity is an error, not a blind retry.

## Docker Compose worker

1. Build the base image:

   ```sh
   docker build --target worker-base -t factory-worker-base:local .
   ```

   It does not include Git, an agent CLI or a verifier. Add them and any
   required CA certificates to a derived image; verify their versions. Set
   `FACTORY_WORKER_IMAGE` to that local image. Compose does not pull it. Use
   `--no-audit --ignore-scripts` for npm installs. For the private registry,
   prompt for and export the token as described in [deployment](deployment.md),
   add `--secret id=factory_npm_token,env=FACTORY_NPM_TOKEN` to the build
   command, and unset the token afterward.
2. Set all eight worker directory paths in `.env` to separate existing
   directories, restricted to the worker user (for example mode `0700`). Do
   not mount the project directory, Docker socket, control-plane database or
   personal home. The container uses UID/GID 1000 and a read-only root
   filesystem; verify Docker's UID mapping and directory access.
3. Place `config.json` in the configured read-only config directory. Adapt
   the example above to use paths under `/worker/credentials`,
   `/worker/repositories` and `/worker/workspaces`; use
   `/worker/homes/<provider>`, `/worker/homes/verify` and `/tmp` for the
   provider HOME, verifier HOME and temporary directory. Put Git on the
   image's process `PATH` and configured environment path. The image must trust
   the control plane's HTTPS certificate.
4. Enroll with the token on stdin, then protect and remove its source:

   ```sh
   cat /secure/path/to/enrollment-token | docker compose --profile worker run --rm --no-deps -T worker enroll --config /worker/config/config.json
   ```

   Do not retry an ambiguous enrollment with the same token.
5. After review and verification on the intended host, start the worker:

   ```sh
   docker compose --profile worker up -d worker
   ```

   This uses the configured HTTPS origin and does not automatically start
   Caddy. Keep credentials out of build arguments and image layers.

## Signing agents in

Codex and Copilot are signed in from Settings. The server runs `codex login --device-auth` or
`copilot login --device-code` with the factory's own folder for that agent, and shows the link and code. The tool keeps
the login in that folder (Copilot in a plain file, as there is no keychain; the folder is private to the factory's
user). Codex needs device code sign-in turned on in ChatGPT's security settings. The worker asks only for jobs of
agents that are connected, and checks again every 10 seconds.

## How Codex and Copilot run

Nobody is there to approve anything, so each is told what it may do:

- **Codex** runs commands in its own sandbox (`--approve-for-me`), with the network on. Outside the workspace it may
  write to the job's factory folder, the agent's own HOME and the parts of the repository's Git folder a commit needs
  (`worktrees/<name>`, `objects`, `refs`, `logs`), but not its config or hooks. Its API key is left out of the commands.
- **Copilot** may use every tool, with a second model screening each action (`--assisted-approval`), like Claude's
  auto mode. It has no sandbox. Its token is left out of the commands.

A tool that writes outside the workspace, such as an SDK that keeps its cache in its own folder, fails in Codex's
read-only sandbox. List those folders in `FACTORY_AGENT_WRITABLE_DIRS` (absolute paths separated by colons; ones that do
not exist are ignored). They are added to what Codex may write and to Copilot's allowed folders. Keep the list short:
every job on those agents can change them.

The files the factory and an agent share (progress, question, review, decisions, plan and proof) are in
`workspaceRoot/J-G.factory/`. Only the events needed afterwards are kept from each tool's stream. Both report a resumed
session's tokens as a running total, so only the new part is recorded.

## Usage limits

Claude is run with `--output-format stream-json --verbose`, which reports the subscription's 5-hour and 7-day usage
during a run. Only the result and those reports are kept from the stream. Codex is asked through `codex app-server`
every 5 minutes; a run that hits its limit is recognised by Codex's own error event. Copilot is recognised by its
error output and gives no figures or reset time. A run stopped by a limit is queued again and starts from the beginning.

## 4. Review and hand off

For job `J` and generation `G`, the workspace is `workspaceRoot/J-G` and the
retained branch is `<type>/<slug>-<id8>` (plus `-G` from the second attempt),
for example `feat/add-login-page-1a2b3c4d`; the dashboard handoff shows it. Changes may be uncommitted. Review and
commit them, then push them yourself; the worker does not push or merge.
Preserve the workspace and shared Git metadata.

An expired attempt becomes interrupted, not automatically retried. Confirm
that the old worker has stopped before retrying. Process supervision cannot
prevent escaped processes or access to same-UID files.

## Playbook and progress notes

Every agent prompt starts with the factory playbook (`playbook/default.md`, edit it in this repository). A
repository can add its own rules in `.factory/playbook.md`; they are appended and cannot remove the defaults. Each
file is read only if it is under 24 KB.

The worker sets `FACTORY_PROGRESS_FILE` (next to the job's worktree, outside it) and asks the agent to append one
plain sentence per line. The worker adds its own lines (started, checks, delivery). Both kinds are sent with
heartbeats and reports, stored per job (latest 300), have job variable values replaced by `••••`, and show in the
job's "What happened" section. The worker opens the progress file without following links.

## Agent questions

The worker sets `FACTORY_QUESTION_FILE`. If an agent cannot go on without a person's decision, it writes one
question there and finishes. The worker reports the job as `waiting` with the question, keeps the lease alive, and
waits (12 hours by default, `answerTimeoutMs`). When someone answers on the job page, the answer arrives with the
next heartbeat and the worker resumes the same agent session with it, then continues to the checks. An agent may ask
at most three times per attempt; after that the job fails. Do not put secrets in answers; use job variables.

## Planner jobs

A goal's planner job arrives with `plan` in its lease. The worker gives the agent the playbook and a planning prompt
instead of the task prompt, and sets `FACTORY_PLAN_FILE`. The agent reads the repository and writes a JSON plan
there (summary, 1 to 30 jobs with title, description, change type, acceptance criteria and dependencies by position;
no loops). The worker checks it (`src/goals/plan.ts`); an invalid plan gets one more try in the same session, then
the job fails. A valid plan is sent with the `ready` report and stored in `goal_plans`. Planner jobs are never
verified, never run the quality checks and never deliver anything. When the plan is stored the server moves the
planner job straight to `done`. A message from the person on the goal page queues it again; the next lease's `plan`
carries the conversation (the last 40 messages, up to 24,000 characters), and the planner writes a new full plan.

### Goals made from GitHub issues

The lease's `plan.issues` holds up to 30 issues as they were when the goal was created (number, title, URL, body up to
6,000 characters). Each planned job lists the issues it covers in `issues`; a number the goal was not given sends the
plan back to the planner. Every job lease also has `issues`: `{ number, closes }`, which delivery writes into the pull
request as `Closes #n` or `Part of #n`.

### Goals for a new project

The planner of a goal with no repository works in an empty repository the local worker keeps, with no remote. Only the
local worker supports this. Agents never create repositories: the server does, when a person approves the plan.

## Decisions and notes

The lease's `repository.knowledge` (decisions and notes from the Reference page, newest first, at most 24 KB) is
added to the playbook as "Decisions and notes for this repository", for planners too, and given to the agent that
fixes merge conflicts. The job's progress notes say when they were handed over. Task agents and planners get
`FACTORY_DECISIONS_FILE` and are asked to record choices and conventions before finishing: a JSON array of at most
five `{ title, context, decision, consequences }`. After a job passes its checks the worker reads it, writes each
decision to `.factory/decisions/<date>-<slug>.md` in the workspace (never through a link and never over an existing
file), so the delivery commit and pull request carry them, and sends them with the `ready` report. A planner's
decisions go with its plan and are not written to a branch. An agent's newer entry archives an agent's older one with
the same title; a person's entries are never changed. An unreadable file is noted in the progress and ignored.

## Quality gates

Each repository can list up to ten check commands (Repositories page, or `checks` in
`PUT /api/v1/repositories/...`). After the agent finishes and the verifier passes, the worker runs them in order with
`/bin/sh -c` in the job's checkout, with the verifier's HOME, the job's own variables and `CI=1`, never with
publishing tokens or agent sign-ins. Each check may run 15 minutes and print 8 MB. When one fails, the worker resumes
the agent's session with the command and the end of its output, then runs the checks again; after two such fixes the
job fails. The output of the last run is saved as the proof file `checks.txt`.

## Review notes and send-backs

The worker also sets `FACTORY_REVIEW_FILE`. Before finishing, an agent writes there anything it is unsure about (a
check it could not run, a guess it made). The worker sends that text (up to 4,000 characters, job variable values
hidden) with the final report, and the Review Queue shows it as "Agent unsure". When a person sends a job back from
Review, their feedback arrives in the next attempt's lease as `feedback` and is added to the agent's prompt.

## Auto-merge

With `auto_merge` the worker opens the pull request as above, then waits (up to 15 minutes) for the checks on the
exact head commit and squash-merges it using the PR title (so semantic-release sees a Conventional Commit). It
merges only when at least one check reported, every check passed, GitHub says the branch is cleanly mergeable and
the head is still the commit the worker pushed; the merge request names that commit, so GitHub refuses if the branch
moved. Required reviews or other branch rules keep it from merging, and the dashboard says why. Anything else leaves
the pull request open with the reason (`not_merged`). The token needs contents and pull requests write access and
read access to checks and commit statuses. Bitbucket pull requests are never merged: that mode behaves as `open_pr`.
