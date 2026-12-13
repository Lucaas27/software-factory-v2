# A User for Each Running Job: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Jobs that run at the same time, or one after another, cannot read or change each other's files or processes.

**Architecture:** Each worker lane owns a slot with its own Linux user and folder. The user a command runs as is
derived from the folder it works in, so most callers stay as they are. The existing `agent` user keeps the sign-ins
made in Settings; a slot gets a copy for the length of a job and is wiped afterwards.

**Tech Stack:** Node 24 (type-strip safe TypeScript), Vitest, sudo, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-12-13-factory-gateway-design.md` (stage 1 only)

## Global Constraints

- Slot users are `agent1` to `agent32` (32 is the highest "jobs at once"), group `agents`; uids 1101 to 1132.
- `FACTORY_AGENT_SLOTS_DIR=/agent/slots`. Unset (local mode): behaviour is exactly as today.
- Slot folder `/agent/slots/agent<n>`: `agent<n>:agent<n>`, mode 0750; `node` is in every slot group.
- Slot mirrors `/agent/shared/agent<n>`: `node:agent<n>`, mode 2750.
- Caches kept between jobs: `.npm`, `.pub-cache`, `.cache`. Above 3 GB per slot they are cleared too.
- Code the worker loads is type-strip safe. No Co-Authored-By or tool names in commits. No machine names in the repo.
- Before each PR: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`.

## Review Focus

- A job leaves a process running (`setsid`, `nohup`): it is gone before the slot takes another job.
- A job plants `.claude/settings.json`, `.gitconfig`, `.npmrc` or a shell profile: the next job does not see it.
- Cleaning a slot fails: the slot takes no further job and says why in the log.
- Two Codex jobs refresh one sign-in: the newer file wins and the Settings sign-in still works.
- The worker is killed mid-job: the slot is cleaned when it starts again.

Known limit, to state in `docs/worker.md`: caches kept in a slot can still be altered by one job and used by the next
job in that slot.

---

### Task 1: The user follows the folder

**Files:** Create `src/agents/slots.ts`; modify `src/agents/agent-user.ts`, `runner.ts`, `codex-app-server.ts`,
`models.ts`, `sign-in.ts`; test `test/agent-user.test.ts`.

**Interfaces:** Produces
`slotUser(n: number): string`, `slotPaths(n: number): { user: string; root: string; shared: string } | undefined`,
`agentUserFor(path?: string): string | undefined` (slot user for a path under the slots folder, else `agentUser()`),
`asAgent(executable, args, env?, cwd?)` (user from `cwd ?? env.HOME`), `killAgentGroup(pid: number, user?: string)`.

- [ ] **Step 1: Failing tests**

```ts
vi.stubEnv("FACTORY_AGENT_SLOTS_DIR", "/agent/slots");
expect(agentUserFor("/agent/slots/agent2/workspaces/x")).toBe("agent2");
expect(agentUserFor("/agent/slots/agent2/../agent3/x")).toBe("agent3");
expect(agentUserFor("/agent/slots/other/x")).toBe("agent");
expect(asAgent("git", ["status"], { HOME: "/agent/slots/agent1/home/git" } as never).args.slice(0, 3))
  .toEqual(["-n", "-u", "agent1"]);
expect(inAgentDirectory("/agent/slots/agent1/tmp")).toBe(true);
```

- [ ] **Step 2:** `npx vitest run test/agent-user.test.ts` fails: `agentUserFor` is not exported.
- [ ] **Step 3:** Implement. File helpers (`readAgentBytes`, `writeAgentFile`, `makeAgentDirectories`,
  `removeAgentPath`, `agentPathExists`, `listAgentFiles`) run as `agentUserFor(path)`; `makeAgentDirectories` groups
  paths by user. The runner passes `cwd` and kills its group as the same user.
- [ ] **Step 4:** `npm test` passes.
- [ ] **Step 5:** Commit `feat: run each command as the user that owns its folder`.

### Task 2: The users and folders exist

**Files:** Modify `Dockerfile`, `scripts/prepare-volumes.sh`, `compose.yaml` (only if a new variable needs it);
test `test/compose.test.ts`.

**Interfaces:** Produces the users, groups and folders in Global Constraints, and `FACTORY_AGENT_SLOTS_DIR`.

- [ ] **Step 1: Failing test:** the Dockerfile text contains `FACTORY_AGENT_SLOTS_DIR=/agent/slots` and
  `node ALL=(%agents) NOPASSWD: ALL`; `prepare-volumes.sh` contains `chmod 750 /agent/work`.
- [ ] **Step 2:** `npx vitest run test/compose.test.ts` fails on the missing text.
- [ ] **Step 3:** Create the users in a loop, keep the `agent` user, extend the sudoers rule, make the folders in
  `prepare-volumes.sh` (safe to run again), and close `/agent/work` to slot users. `/opt/flutter` stays readable.
- [ ] **Step 4:** Test passes. `docker compose build` succeeds, and in a throwaway project
  (`-p slots-check`, its own volumes, removed afterwards) `id node` lists `agent1`.
- [ ] **Step 5:** Commit `feat: add a system user for each job slot`.

### Task 3: A lane works in its slot

**Files:** Modify `src/workers/lanes.ts`, `local.ts`, `local-repositories.ts` (only if a path is assumed);
test `test/lanes.test.ts`, `test/local-worker.test.ts`.

**Interfaces:** Consumes `slotPaths`. Produces `runLanes({ run: (lane: number) => Promise<void> })`, lanes numbered
from 1; `slotWorkerConfig(n)` in `local.ts` returning the `WorkerBootstrapConfig` and repository resolver for a slot.

- [ ] **Step 1: Failing tests:** `runLanes` with `count: () => 2` calls `run` with 1 and 2, and a restarted lane keeps
  its number; with slots set, two lanes get different `runners.claude.home`, `tempDirectory`, repository, workspace
  and mirror folders.
- [ ] **Step 2:** Both fail.
- [ ] **Step 3:** Build config and resolver per lane. In a slot, `PATH` uses the slot's Flutter copy (Task 4) in place
  of `/opt/flutter/bin`, and so does `FACTORY_AGENT_WRITABLE_DIRS`. Without slots, one shared config as today.
- [ ] **Step 4:** `npm test` passes.
- [ ] **Step 5:** Commit `feat: give each worker lane its own folders`.

### Task 4: Prepare and clean a slot

**Files:** Create `src/workers/slot.ts`; modify `src/workers/bootstrap.ts`, `execution.ts`, `local.ts`;
test `test/slot.test.ts`.

**Interfaces:** Produces `prepareSlot(n: number, masterHomes: Record<string, string>): Promise<void>` and
`cleanSlot(n: number, masterHomes: Record<string, string>): Promise<void>`;
`WorkerExecutionOptions.onClaimed?: () => Promise<void>` (awaited before the workspace is made);
`runWorker` options `slot?: { claimed(): Promise<void>; finished(): Promise<void> }`.

- [ ] **Step 1: Failing tests** (temporary folders, commands stubbed to the current user):
  after `cleanSlot`, `home/claude/.claude/settings.json` and `home/claude/.gitconfig` are gone and
  `home/claude/.npm/x` remains; a newer `auth.json` in the slot is copied back to the master home, an older one is not;
  `finished()` runs after a failed job too; when it throws, `runWorker` rejects and claims nothing more.
- [ ] **Step 2:** `npx vitest run test/slot.test.ts` fails.
- [ ] **Step 3:** `cleanSlot` in this order: `kill -s KILL -1` as the slot user (its own exit status ignored); copy
  back changed sign-in files; delete the user's files in `/tmp`; delete everything in the slot except the caches;
  clear caches above 3 GB. `prepareSlot` copies sign-in files from the master homes with mode 0600 and copies
  `/opt/flutter` into the slot if absent. Each lane cleans its slot before its first claim.
- [ ] **Step 4:** `npm test` passes.
- [ ] **Step 5:** Commit `feat: wipe a job slot between jobs`.

### Task 5: The Source page sees every slot

**Files:** Modify `src/source/browse.ts`; test `test/source*.test.ts`.

**Interfaces:** `sourceBrowser({ root, slotsRoot? })`.

- [ ] **Step 1: Failing test:** job branches in two slot checkouts and in the old `root` checkout are all listed, the
  default branch once, and a file opens from whichever checkout holds its branch.
- [ ] **Step 2:** It fails: only `root` is read.
- [ ] **Step 3:** Collect checkouts from `root` and each slot; take the default branch from the newest fetch; remember
  which checkout each branch came from. Pass `slotsRoot` from `src/server/admin/runtime.ts`.
- [ ] **Step 4:** `npm test` passes.
- [ ] **Step 5:** Commit `fix: show job branches from every slot on the Source page`.

### Task 6: Prove it in the image and document it

**Files:** Modify `scripts/check-isolation.mjs`, `docs/worker.md`, `docs/deployment.md`, `docs/progress.md`,
`docs/HANDOFF.md`.

- [ ] **Step 1:** Add checks: `agent1` cannot read `agent2`'s files, mirrors, or `/proc/<pid>/environ`, nor
  `/agent/work`; a `setsid sleep` started as `agent1` is gone after `cleanSlot(1)`; `node` can read a slot's files.
- [ ] **Step 2:** In the throwaway project, `node scripts/check-isolation.mjs` prints only `ok` lines.
- [ ] **Step 3:** Update the documents, including the known limit about caches and the disk each used slot takes
  (Flutter about 1.5 GB plus caches).
- [ ] **Step 4:** All four checks in Global Constraints pass; open the PR.
- [ ] **Step 5:** After merge: back up, deploy, run the isolation check live, then run two jobs at once: one Flutter
  job on each agent you use, including Codex, and confirm its Settings sign-in still works afterwards.
