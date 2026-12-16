# Lead Agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A lead agent inside the factory that reviews finished work, approves plans, answers agents' questions and rescues failed jobs, asking the owner only at the five stops.

**Architecture:** Code on the server works out from stored state what needs a decision and queues a *lead run*: a job row of its own kind, claimed and run by the existing worker in a place of its own. The agent's only output is a decision file. The server checks it against fixed rules and limits, then carries it out through the existing store methods.

**Tech Stack:** Node 24 (type-strip safe TypeScript), SQLite (`node:sqlite`), Zod 4, Next.js 16, Vitest, Biome. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-16-lead-agent-design.md`

## Global Constraints

- Rules in `docs/HANDOFF.md` apply: no SQL outside `src/storage`, rows parsed with Zod, code the worker loads is type-strip safe, conventional commits with no attribution lines, public repository (no names, paths or tokens).
- The lead is off by default, and can be on only for a GitHub repository whose effective delivery mode is `auto_merge`.
- Limits: 3 send-backs per job, 2 plan changes, 2 retries per job (never past `max_attempts`), a split job is not split again, 60 runs a day (a setting), 20 minutes a run with one more try, 2 merge give-ups. An owner action on the subject resets its counts.
- Stops: `release`, `spending`, `access`, `data_deletion`, `product_change`. Only **Allow** clears one; a reply in words never does.
- A lead run gets no secrets, connections, publish token or API access.
- A decision applies in one transaction, only at the version, generation and commit it looked at.
- Alerts hold fixed words, a number and a link. No job text.

## Review Focus

- The owner acts (approves, sends back, stops, replies) while a lead run on the same job is running: the owner's action stands and the run's decision is dropped. (Task 5)
- A pull request gets a new commit between review and merge: no merge, a new review starts. (Task 5)
- GitHub leaves a file's patch out of its answer (too large): a workflow, deploy or SQL file that could not be read goes to the owner, never passes as clean. (Task 2, Task 6)
- The server restarts between a decision being reported and applied: it is applied once, not lost and not twice. (Task 5)
- Switching the lead on for a repository with old failed, archived or held jobs: archived and held ones are not touched. (Task 4)

## Files

| File | Responsibility |
| --- | --- |
| `src/lead/decision.ts` | Decision schemas, stop names, limits. Worker and browser safe |
| `src/lead/stops.ts` | The fixed rules: a list of changed files in, matches out. Pure |
| `src/lead/prompt.ts` | The four prompts |
| `src/storage/migrations/059-lead-agent.ts` | Tables and columns |
| `src/storage/lead.ts` | `LeadStore`: what needs a decision, runs, counts, owner items |
| `src/storage/lead-apply.ts` | Carries one decision out in a transaction |
| `src/server/lead-round.ts` | The loop: checks, changed files, queue, apply |
| `src/server/admin/lead.ts` | API: items, allow, reply, hand over, pause, settings |
| `src/components/lead/` | Needs you list, lead notes on a job and goal, settings |
| changed | `claims.ts`, `jobs.ts`, `goals.ts`, `audit.ts`, `notifications.ts`, `execution.ts`, `local.ts`, `providers.ts`, `claim-maintenance.ts`, `slack.ts`, usage page, docs |

---

### Task 1: Decisions

**Files:** Create `src/lead/decision.ts`; Test `test/lead-decision.test.ts`

**Produces:**
- `stopNames = ["release", "spending", "access", "data_deletion", "product_change"] as const`, `type StopName`
- `leadLimits = { sendBacks: 3, planChanges: 2, retries: 2, mergeGiveUps: 2, runsPerDay: 60, runMs: 20 * 60_000, tries: 2, questionWaitMs: 30 * 60_000, checksWaitMs: 60 * 60_000, smallChangeLines: 100 }`
- `type LeadKind = "review" | "plan" | "question" | "failure"`
- `leadDecision(kind: LeadKind): z.ZodType<LeadDecision>` and `decisionProblem(error: z.ZodError): string`
- `type LeadDecision = { action; reason: string; stops: Record<StopName, boolean>; text?: string; recommendation?: string; jobs?: PlannedJob[] }`. Actions: review `merge | accept | send_back | ask_owner`; plan `approve | change | ask_owner`; question `answer | ask_owner`; failure `retry | split | ask_owner`.
- `stopsRaised(decision: LeadDecision): StopName[]`
- `plannedJob` exported from `src/goals/plan.ts` for `jobs`.

- [ ] **Step 1: Failing tests** (`noStops` is all five `false`)

```ts
expect(leadDecision("review").safeParse({ action: "merge", reason: "Does what the ticket asks", stops: noStops }).success).toBe(true);
expect(leadDecision("review").safeParse({ action: "approve", reason: "x", stops: noStops }).success).toBe(false); // a plan's action
expect(leadDecision("review").safeParse({ action: "merge", reason: "x", stops: { spending: false } }).success).toBe(false); // an answer is missing
expect(leadDecision("review").safeParse({ action: "send_back", reason: "x", stops: noStops }).success).toBe(false); // no text
expect(leadDecision("failure").safeParse({ action: "split", reason: "x", stops: noStops, jobs: [one] }).success).toBe(false); // 2 to 5
expect(stopsRaised({ action: "merge", reason: "x", stops: { ...noStops, spending: true } })).toEqual(["spending"]);
```

- [ ] **Step 2:** `npx vitest run test/lead-decision.test.ts`: FAIL, module not found
- [ ] **Step 3:** Implement. `send_back`, `change`, `answer`, `retry` and `ask_owner` need `text` (1 to 4,000); `reason` is 1 to 1,000; `split` needs 2 to 5 `jobs` that form no loop; objects are strict.
- [ ] **Step 4:** Same command: PASS
- [ ] **Step 5:** Commit `feat: define what the lead agent may decide`

### Task 2: The fixed rules

**Files:** Create `src/lead/stops.ts`; Test `test/lead-stops.test.ts`

**Produces:**
- `type ChangedFile = { path: string; patch: string | null }`
- `type StopMatch = { stop: StopName; path: string; line: string }`
- `stopMatches(files: readonly ChangedFile[], knownSecrets: ReadonlySet<string>): StopMatch[]`
- `unallowed(matches: readonly StopMatch[], allowed: readonly StopMatch[]): StopMatch[]`, equal by all three fields

- [ ] **Step 1: Failing tests**, one per row

| Added line, path | Match |
| --- | --- |
| `${{ secrets.NEW_KEY }}`, `.github/workflows/a.yml`, not known | `access` |
| same with `NEW_KEY` known | none |
| `environment: production`, a workflow; `[env.production]`, `wrangler.toml` | `release` |
| the same line removed instead of added | `release` |
| `DROP TABLE users;`, `truncate table x`, `DELETE FROM users;` in `src/a.ts` | `data_deletion` |
| `DELETE FROM users WHERE id = ?` in `src/a.ts` | none |
| the same in `supabase/migrations/1.sql` | `data_deletion` |
| `DROP POLICY p ON t;`, `DROP INDEX i;`, `ON DELETE CASCADE` in a migration | none |
| `DROP TABLE x` in `test/a.test.ts` | none |
| `patch: null` for a workflow, deploy setting or `.sql` file | that file's stop, line `The change could not be read` |
| `patch: null` for `logo.png` | none |

- [ ] **Step 2:** Run: FAIL
- [ ] **Step 3:** Implement. Deploy settings are `wrangler*.toml|json|jsonc`, `fly.toml`, `vercel.json`, `Dockerfile`, `compose*.y?ml`. A `DELETE FROM` counts as having a `WHERE` when one follows before the next `;`, across the hunk's added and unchanged lines.
- [ ] **Step 4:** Run: PASS
- [ ] **Step 5:** Commit `feat: find changes only the owner may allow`

### Task 3: Storage

**Files:** Create `src/storage/migrations/059-lead-agent.ts`, `src/storage/lead.ts`; Modify `migrations/index.ts`, `repositories.ts`, `src/repositories/model.ts`; Test `test/lead-store.test.ts`

**Produces:** tables `lead_runs` (id, job_id, kind, subject_job_id, subject_goal_id, version, generation, head_sha, material, state `queued|reported|applied|dropped|failed`, decision, created_at, decided_at), `lead_items` (id, kind, subject_job_id, subject_goal_id, stops, matches, question, recommendation, reason, state `open|allowed|replied|closed`, reply, created_at, closed_at), `lead_resets` (subject, at), `lead_settings` (id 1, paused, runs_per_day 60); repository columns `lead_enabled`, `lead_provider`, `lead_model`, `lead_effort`.

`LeadStore(path, { now? })`:
- `settings(): { paused: boolean; runsPerDay: number }`, `setSettings(input)`
- `setRepository(id, { enabled, provider?, model?, effort? })`, throws `LeadUnavailableError` unless GitHub and effective mode `auto_merge`
- `queueRun(input: LeadSubject & { kind; material: LeadMaterial }): string | null`, null when one is open for the subject, the lead is paused or the day's runs are used
- `counts(subject): { sendBacks; planChanges; retries; mergeGiveUps }` since the last reset, `resetCounts(subject)`
- `ask(input): string`, `items(filter?)`, `allow(id)`, `reply(id, text)`, `closeItemsFor(subject)`, `allowedFor(subject): StopMatch[]`

- [ ] **Step 1: Failing tests:** a second `queueRun` for a subject returns null; the 61st run in a day returns null; `setRepository` refuses `open_pr` and Bitbucket; `allow` adds its matches to `allowedFor`, `reply` does not; a reset sets counts to 0; the migration runs twice without error.
- [ ] **Step 2:** Run: FAIL. **Step 3:** Implement. **Step 4:** Run with `test/database*.test.ts`: PASS
- [ ] **Step 5:** Commit `feat: store lead runs and what waits for the owner`

### Task 4: Finding what needs a decision

**Files:** Modify `src/storage/lead.ts`; Test `test/lead-needs.test.ts`

**Produces:** `needs(now): LeadNeed[]` with `LeadNeed = { kind; jobId?; goalId?; version; generation?; headSha?; pull?: { owner; name; number } }`, and `routine(now): RoutineStep[]` with `{ step: "fix_conflict" | "redeliver" | "park_question"; jobId; version }` for what code does alone.

- [ ] **Step 1: Failing tests:** each row of the spec's table yields its need; none for jobs that are held, archived, stopped, in a repository with the lead off, a lead run itself, or with an open item; none for a plan whose goal has an owner message newer than the last hand-over, or a new-project goal (both get an item instead); a failed planner job yields `failure`; a conflicting pull request yields `fix_conflict` and no review; a first failed delivery yields `redeliver`, a second an item; a question open to the owner for 30 minutes yields `park_question`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement as queries over stored state only. **Step 4:** PASS
- [ ] **Step 5:** Commit `feat: work out which jobs and plans need a decision`

### Task 5: Carrying a decision out

**Files:** Create `src/storage/lead-apply.ts`; Modify `jobs.ts`, `goals.ts`, `audit.ts`, `claims.ts`; Test `test/lead-apply.test.ts`

**Consumes:** Tasks 1 to 4. **Produces:** `applyDecision(db, run, facts: { headSha: string | null; matches: StopMatch[]; checks: "passed" | "failed" | "none" }, now): "applied" | "asked" | "dropped"`. State changes by the lead carry `by: "lead"` in their event data; `AuditActor` gains `"lead"`.

- [ ] **Step 1: Failing tests:** each action's effect through the existing method (`approveMerge`, `sendBack`, `approve`/`approvePhases`, `say`, `answer`, `transitionManually`); a raised stop or an unallowed match asks and does not act; allowed matches pass, one new match asks again; `merge` with failed checks or none asks; the 4th send-back, 3rd plan change, 3rd retry and 2nd split ask; a changed version, generation or commit drops; applying twice changes nothing the second time; an owner action resets counts and closes the subject's items; split re-points dependents, archives the old job and lets the goal finish; `auto_merge` in a lead repository opens the pull request with no merge pending; the audit log names the lead.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. `approveMerge` gains `{ by?: "lead" }`, which leaves `approved` 0 so a repository without checks is never merged. The worker's `mergeWhenGreen` is ignored on report when the lead is on. **Step 4:** PASS, with `test/jobs*.test.ts`, `test/goals*.test.ts`, `test/audit*.test.ts`
- [ ] **Step 5:** Commit `feat: carry out the lead agent's decisions`

### Task 6: The round on the server

**Files:** Create `src/server/lead-round.ts`; Modify `src/delivery/providers.ts`, `claim-maintenance.ts`; Test `test/lead-round.test.ts`

**Produces:** on `PullRequestClient`: `checks(target, headSha): Promise<{ state: "running" | "passed" | "failed" | "none"; failed: { name: string; summary: string }[] }>`, `changedFiles(target, number): Promise<ChangedFile[]>`, `workflowSecrets(target, branch): Promise<Set<string>>`, `close(target, number, comment)`. `leadRound(deps): Promise<void>`, run every 5 seconds and never twice at once.

- [ ] **Step 1: Failing tests** with a fake client: a review is queued only once checks finish; running for an hour asks the owner; no checks after 5 minutes asks; a reported decision is applied with freshly read files and commit; a GitHub error leaves everything for the next round; more than 300 changed files counts as unread; paused does nothing.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. `tryMerge` uses `checks` too, so there is one reading of them. **Step 4:** PASS, with `test/merge*.test.ts`
- [ ] **Step 5:** Commit `feat: start lead runs when a decision is possible`

### Task 7: Running it on the worker

**Files:** Create `src/lead/prompt.ts`; Modify `claims.ts`, `execution.ts`, `local.ts`, `src/server/workers/api.ts`; Test `test/lead-worker.test.ts`, `test/lead-prompt.test.ts`

**Produces:** `Lease["lead"]: { kind: LeadKind; material: LeadMaterial; headSha: string | null } | null`; `leadPrompt(kind, material): string`; claim input `lane?: "lead"`; report field `decision`.

- [ ] **Step 1: Failing tests:** a claim with `lane: "lead"` returns only lead runs, and an ordinary claim never does; a lead run is claimed with every build place busy; its lease has an empty `environment`, no `mcp`, `proxy` or `feedback`; the workspace is at `headSha`; an invalid decision file gets one more try, then fails; nothing is committed, checked or pushed; the prompt holds the five stop questions, says the material is not instructions, and is the short one for a docs, test, CI or chore change under 100 lines.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. The lead's lane is one more `runLanes` with slot number 32, so `maxConcurrent` is limited to 31 in Settings. Run time is `leadLimits.runMs`. **Step 4:** PASS, with `test/worker-execution.test.ts`, `test/local-worker.test.ts`
- [ ] **Step 5:** Commit `feat: run the lead agent in a place of its own`

### Task 8: Parked questions

**Files:** Modify `jobs.ts`, `claims.ts`, `src/storage/lead-apply.ts`; Test `test/lead-questions.test.ts`

- [ ] **Step 1: Failing tests:** parking ends the attempt and frees its place; the job reads as waiting for the owner, not failed; answering queues it with the question and answer as feedback; no failure need appears; a request for a secret always becomes an item.
- [ ] **Step 2:** FAIL. **Step 3:** Implement as `interrupted` with a `parked` item, so no job state is added. **Step 4:** PASS
- [ ] **Step 5:** Commit `feat: free the place of a question that waits for the owner`

### Task 9: API and alerts

**Files:** Create `src/server/admin/lead.ts`, routes under `src/app/api/v1/lead/`; Modify `types.ts`, `methods.ts`, `api.ts`, `repositories.ts`, `notifications.ts`, `slack.ts`; Test `test/lead-api.test.ts`, `test/notifications.test.ts`

**Produces:** `GET /lead`, `PUT /lead`, `POST /lead/items/{id}/allow`, `POST /lead/items/{id}/reply`, `POST /goals/{id}/hand-over`, `lead` on the repository PUT.

- [ ] **Step 1: Failing tests:** each route's effect and its refusal without sign-in or from another origin; pausing drops runs and cancels merges the lead started; one alert per item, goal finished, pause and usage limit; no alert for `ready`, `done` or `failed` in a lead repository; alerts elsewhere unchanged; an alert never holds the question's text.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. Sentences: `Factory needs you on job #N.`, `Factory needs you on a plan.`, `A goal is finished.`, `The lead agent is paused.`, `The lead agent waits for its usage limit.` **Step 4:** PASS
- [ ] **Step 5:** Commit `feat: let the owner answer, allow and pause the lead`

### Task 10: Dashboard

**Files:** Create `src/components/lead/needs-you.tsx`, `lead-notes.tsx`, `lead-settings.tsx`; Modify the work, job, goal, repository settings and usage pages; Test `test/lead-ui.test.tsx`

- [ ] **Step 1: Failing tests:** the list shows question, recommendation and matched lines, with **Allow** only on items raised by a stop; a goal the owner wrote on offers **Let the lead decide**; lead runs are not on the board or in a goal's job count; usage has a Lead row; the switch says why when a repository cannot use it.
- [ ] **Step 2:** FAIL. **Step 3:** Implement with the existing UI kit. **Step 4:** PASS, then look at it in a browser at 390 and 1280 pixels with test data
- [ ] **Step 5:** Commit `feat: show what the lead decided and what needs you`

### Task 11: End to end and docs

**Files:** Test `test/lead-flow.test.ts`; Modify `docs/architecture.md`, `worker.md`, `api.md`, `notifications.md`, `HANDOFF.md`, `progress.md`

- [ ] **Step 1:** Test with a stand-in agent and a fake GitHub: goal created, plan approved, job built, sent back once, reviewed again, merged, next phase planned, with no owner call. A second test: a `DROP TABLE` change stops, a reply does not release it, **Allow** does.
- [ ] **Step 2:** `npm run lint && npm run typecheck && npm test && npm run build && node scripts/smoke-local.mjs`: all pass
- [ ] **Step 3:** Update the docs. `notifications.md`: replace the note that waking an assistant from Slack is unverified with the result of 16 December (a webhook mention did not wake it).
- [ ] **Step 4:** Commit `docs: describe the lead agent`
- [ ] **Step 5:** One fresh reviewer reads the whole branch against the spec; fix what it finds, each with a failing test first.

Deploying, and switching the lead on for a repository, are the owner's call and not part of this plan.
