# Design Stage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `product new: …` in Slack produces a versioned, tappable design (brief, flow, mockups, style, goals) that the
owner shapes by replying and approves with one tap; approval creates the public repository with `design/` in it and
starts the goals, and goal 2 waits for the owner's **Looks right** on goal 1.

**Architecture:** The design is a product plan (today's `brief` + `phases`) plus a design pack the planner job writes to
a folder. The worker checks the folder, uploads each file (as it does proofs), and the server keeps them as version N of
the goal's design until approval. The dashboard serves a version at `/design/<goal>/v<N>/` behind sign-in with a
sandboxing policy. One approval service, used by Slack and the dashboard, creates the repository, commits the approved
pack to `design/`, deletes the stored versions and splits the goal into phases.

**Tech Stack:** Next.js route handlers, Node 24 `node:sqlite`, Zod, Vitest, Slack Block Kit, the GitHub REST API.

**Spec:** `docs/superpowers/specs/2026-12-17-design-stage-design.md` (read it with
`docs/superpowers/specs/2026-12-17-app-workflow-overview.md`).

## Global Constraints

- Code the worker loads (`src/goals/*`, `src/workers/*`, `src/lead/*`) is type-strip safe: no enums, namespaces or
  parameter properties; relative imports end in `.ts`.
- Tests first; fake CLIs and real local Git; no DOM. Parse request bodies and database rows with Zod.
- No SQL outside `src/storage`. The next migration is `065`; it must be safe to run twice.
- The repository is public: no machine names, tokens or personal details. Never log secrets or pack contents.
- A design pack: at most 40 files, 512 KB a file, 4 MB in all ("at most a few megabytes; the factory refuses larger").
- Pack pages: plain HTML and CSS only. Refused: scripts, event attributes, forms, frames/objects/embeds, `<base>`,
  `<meta http-equiv>`, and any outside address (`http:`, `https:`, `//` in `href`, `src` or `url()`).
- At most **three** questions from the planner, in one message. 5 to 7 screens.
- Only the owner approves a design or taps **Looks right**. The lead never does.
- A new product's repository: public, lead switched on, delivery mode `auto_merge`.
- After approval no version of the design is reachable on the factory.
- Slack copy uses the spec's words: "Designing <name>. I'll message you when it's ready, usually in about N minutes." and
  "Design v<N> for <name> is ready: brief, <S> screens, <G> goals. Open on your phone → <link>".
- Each finished slice: update `docs/api.md`, `docs/slack.md` (or the page that describes Slack chat), `docs/worker.md`
  where behaviour changes, and add a line to `docs/progress.md`. `npm run lint && npm run typecheck && npm test` green.

## Review Focus

- **The owner opens a design link while signed out on their phone.** Expect a redirect to the dashboard's sign-in, not a
  JSON 401. Test in Task 5.
- **A reply arrives while the planner is still writing version N.** Expect one queued rerun and version N+1 after it,
  never two versions from one run and never an Approve on a version still being written. Test in Task 7.
- **Approve tapped twice, or repository creation fails half way.** Expect one repository, no second create; a retry
  continues from the saved repository instead of creating another. Test in Task 8.
- **A pack that sneaks content past the checker** (upper-case `<SCRIPT`, `oNcLiCk=`, `javascript:` links, `url(//x)`,
  `../` paths). Expect refusal; and even if a page slipped through, it is served with `sandbox` and no `allow-scripts`.
  Tests in Tasks 1 and 5.
- **Goal 1 finishes while the owner has not answered, and they reply instead of tapping.** Expect goal 2 to keep waiting
  and a new **Looks right** message after the fix goal finishes. Test in Task 9.

---

## File Structure

| File | Responsibility |
| --- | --- |
| `src/goals/design-pack.ts` (new) | Pack rules: allowed paths, size limits, HTML checks, required files. Pure, type-strip safe. |
| `src/goals/plan.ts` | `sampleApp` on a phase; `designProblem`; design rules in `plannerPrompt`. |
| `playbook/design.md` (new) | The design playbook (house style, Apple rules, checklist, self-review loop). |
| `playbook/default.md` | "Build to `design/` when it exists." |
| `src/storage/migrations/065-design-stage.ts` (new) | Columns and the `design_files` table. |
| `src/storage/designs.ts` (new) | `DesignStore`: stage, seal, read, delete a goal's design versions. |
| `src/storage/goals.ts` | Design goals, new products split into phases, look check, fix goals. |
| `src/workers/execution.ts`, `src/server/workers/api.ts`, `src/app/api/v1/workers/design/route.ts` (new) | Collect, check and upload the pack. |
| `src/server/admin/designs.ts` (new), `src/app/design/[goalId]/[version]/[[...file]]/route.ts` (new) | Serve a version behind sign-in. |
| `src/scm/github-commit.ts` (new) | Commit a set of files to a branch through the Git data API. |
| `src/server/product-approval.ts` (new) | The one approval path for products, used by Slack and the dashboard. |
| `src/slack/handle.ts`, `src/slack/messages.ts`, `src/storage/slack.ts`, `src/server/slack-chat.ts` | `product new:`, the design message, **Looks right**. |
| `src/lead/decision.ts`, `src/server/lead-material.ts`, `src/lead/prompt.ts` | Screenshots and mockup shots given to the lead as images. |

---

### Task 1: Design pack rules

**Files:**
- Create: `src/goals/design-pack.ts`
- Test: `test/design-pack.test.ts`

**Interfaces:**
- Produces:
  - `export const designLimits = { files: 40, fileBytes: 512 * 1024, totalBytes: 4 * 1024 * 1024 }`
  - `export const requiredDesignFiles = ["index.html", "brief.md", "flow.md", "style.md", "tokens.json"]`
  - `export const designPath: z.ZodString` (a path is `name.html|md|json` at the top, or `shots/name.png`;
    `name` matches `^[a-z0-9][a-z0-9-]{0,63}$`)
  - `export function designFileProblem(path: string, bytes: Uint8Array): string | null`
  - `export function designPackProblem(files: readonly { path: string; bytes: Uint8Array }[]): string | null`
  - `export function screenCount(files: readonly { path: string }[]): number` (HTML pages other than `index.html`)

- [ ] **Step 1: Write the failing tests**

```ts
const page = (body: string) => new TextEncoder().encode(`<!doctype html><style>p{}</style>${body}`);
const pack = (extra: Record<string, string> = {}) => Object.entries({
  "index.html": "<a href=\"home.html\">Home</a>", "home.html": "<p>Hi</p>", "brief.md": "#", "flow.md": "#",
  "style.md": "#", "tokens.json": "{}", ...extra,
}).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }));

it("accepts a plain pack", () => expect(designPackProblem(pack())).toBeNull());
it("needs every required file", () =>
  expect(designPackProblem(pack().filter((f) => f.path !== "flow.md"))).toMatch(/flow\.md/));
it.each([
  "<SCRIPT>x</SCRIPT>", "<p oNcLiCk=\"x\">", "<a href=\"javascript:x\">", "<form>", "<iframe>", "<object>",
  "<embed>", "<base href=\"/\">", "<meta http-equiv=\"refresh\">", "<img src=\"https://x\">",
  "<a href=\"//x\">", "<p style=\"background:url(//x)\">", "<style>@import 'x';</style>",
])("refuses %s", (html) => expect(designFileProblem("home.html", page(html))).not.toBeNull());
it.each(["../x.html", "a/b.html", "Home.html", "x.js", "shots/x.jpg", "shots/../x.png"])(
  "refuses the path %s", (path) => expect(designFileProblem(path, page(""))).not.toBeNull());
it("refuses a png that is not a png", () =>
  expect(designFileProblem("shots/home.png", page(""))).toMatch(/picture/));
it("refuses more than 4 MB in all", () =>
  expect(designPackProblem([...pack(), ...Array.from({ length: 9 }, (_, i) =>
    ({ path: `p${i}.md`, bytes: new Uint8Array(500 * 1024) }))])).toMatch(/4 MB/));
it("counts screens", () => expect(screenCount(pack({ "log.html": "" }))).toBe(2));
```

- [ ] **Step 2: Run** `npx vitest run test/design-pack.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Check HTML case-insensitively on the decoded text. Refuse `<script`, `<form`, `<iframe`,
  `<frame`, `<object`, `<embed`, `<base`, `<meta[^>]+http-equiv`, `@import`, any attribute matching `\son[a-z]+\s*=`,
  `javascript:` and `data:text/html`, and any `href`/`src`/`url(` value starting with `http:`, `https:` or `//`.
  `tokens.json` must parse as JSON. A `.png` must start with the PNG signature bytes. Problems are plain sentences
  naming the file (they go back to the planner).
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(goals): check design packs`.

---

### Task 2: Design plans and the design playbook

**Files:**
- Modify: `src/goals/plan.ts`
- Create: `playbook/design.md`
- Modify: `playbook/default.md`, `src/playbook/files.ts` (show the design playbook on the Playbooks page)
- Test: `test/goal-plan.test.ts`, `test/playbooks.test.ts` (or the existing playbook test file)

**Interfaces:**
- Produces:
  - `plannedPhase` gains `sampleApp: z.literal(true).optional()`.
  - `export function designProblem(plan: GoalPlan, newProduct: boolean): string | null`: a product plan (`brief` and
    `phases`) whose first phase has `sampleApp: true` and no other phase has it; for a new product also `repository`.
  - `goalPlan` no longer refuses `phases` with `repository` (the store decides which goals may have that).
  - `plannerPrompt(..., product = false, design: "new" | "existing" | null = null)`: a new last parameter.
  - `readBuiltInPlaybooks` also returns `{ id: "design", title: "Design playbook", appliesTo: "the planner, when it designs a product" }`.
  - `export async function readDesignPlaybook(directory: string): Promise<string>`.

- [ ] **Step 1: Write the failing tests**

```ts
it("needs goal 1 to be the sample-data app", () => {
  const plan = goalPlan.parse({ summary: "s", brief: "b", phases: [{ title: "a", description: "d" }, { title: "b", description: "d" }] });
  expect(designProblem(plan, false)).toMatch(/first goal/);
});
it("needs a repository for a new product", () => {
  const plan = goalPlan.parse({ summary: "s", brief: "b",
    phases: [{ title: "a", description: "d", sampleApp: true }, { title: "b", description: "d" }] });
  expect(designProblem(plan, true)).toMatch(/repository/);
  expect(designProblem(plan, false)).toBeNull();
});
it("allows only one sample-data goal", () => { /* sampleApp on phases 0 and 1 → /only the first/ */ });
it("tells a designing planner the pack folder, the screen limit and the three-question limit", () => {
  const prompt = plannerPrompt({ title: "t", description: "d" }, "", [], true, false, "", true, "new");
  expect(prompt).toContain("FACTORY_DESIGN_DIR");
  expect(prompt).toMatch(/5 to 7 screens/);
  expect(prompt).toMatch(/at most three questions/);
  expect(prompt).toContain('"sampleApp": true');
  expect(prompt).toMatch(/"private": false/);
});
it("asks an existing repository's planner for a pack only when it has screens", () => {
  expect(plannerPrompt(goal, "", [], false, false, "", true, "existing")).toMatch(/only if this repository has screens/);
});
```

- [ ] **Step 2: Run** `npx vitest run test/goal-plan.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Design rules (one constant, `designRules`) say:
  - write the pack's files flat into `FACTORY_DESIGN_DIR` with the names from Task 1;
  - pages are self-contained: CSS in a `<style>` element in each page, icons as inline SVG, no outside files;
  - screens link to each other with relative links; a state switcher of links leads to `<screen>-empty.html`,
    `<screen>-loading.html` and `<screen>-error.html`;
  - a screenshot of every screen goes in `shots/<screen>.png`, at 390×844;
  - the plan's first phase is "the real app with sample data, from the approved design", with `"sampleApp": true`;
  - questions: at most three, in one question file, only when something needed is missing;
  - for `"new"`, add `"repository": {"name": "...", "description": "...", "private": false}`;
  - for a product with a web app, pages also lay out at 1280 wide, and the self-review checks that width too;
  - earlier versions are in `FACTORY_DESIGN_VERSIONS` (see Task 4): start from the newest, or from the one the
    person names.

  `newProjectPlanRules` is not used when `design === "new"` (a product has phases, not jobs). The planner gets
  `playbook/design.md` instead of the job playbook when `design` is set. `playbook/design.md` holds the spec's
  "The design playbook" section as rules: house style, HIG hard rules (44-point targets, safe areas, dynamic type, dark
  mode, standard navigation; Material where Android differs), the five-step brief, 5 to 7 screens, the checklist, and
  the self-review loop at 390×844 and 375×667 for up to three rounds. `playbook/default.md` gains: "When the
  repository has `design/`, build screens to it: same screens, names, states, tokens and copy. Name screenshot proofs
  after the screen (`home.png`)."
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(goals): plan products with a design`.

---

### Task 3: Storage for designs and design goals

**Files:**
- Create: `src/storage/migrations/065-design-stage.ts`; list it in `src/storage/migrations/index.ts`
- Create: `src/storage/designs.ts`
- Modify: `src/storage/goals.ts`
- Test: `test/designs.test.ts`, `test/goals.test.ts`

**Interfaces:**
- Migration 065 adds `goals.design TEXT NULL CHECK (design IN ('new','existing'))`, `goals.look_check INTEGER NOT NULL
  DEFAULT 0`, `goals.looked_at INTEGER NULL`, `goals.fixes_goal_id TEXT NULL`, `goal_plans.design_version INTEGER NULL`,
  and `design_files (goal_id TEXT NOT NULL, job_id TEXT NOT NULL, generation INTEGER NOT NULL, version INTEGER NULL,
  path TEXT NOT NULL, bytes BLOB NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (job_id, generation, path))` with an
  index on `(goal_id, version)`.
- `DesignStore` (constructor `(source: string | DatabaseSync)`):
  - `stage(goalId: string, jobId: string, generation: number, path: string, bytes: Uint8Array, now?: number): void`
    runs `designFileProblem` and the pack's running total; throws `InvalidDesignError`.
  - `seal(goalId: string, jobId: string, generation: number, planId: number): number | null`: checks
    `designPackProblem` over the staged files; on success gives them `version = max + 1`, sets
    `goal_plans.design_version`, returns the version; on failure deletes them and returns null.
  - `file(goalId: string, version: number, path: string): Uint8Array | null`
  - `files(goalId: string, version: number): { path: string; bytes: Uint8Array }[]`
  - `latest(goalId: string): number | null`
  - `remove(goalId: string): void` (all versions and staged files)
- `GoalStore`:
  - `goalInput` gains `design: z.enum(["new", "existing"]).optional()`. `create` with `repositoryId: NEW_PROJECT_ID`
    and `design: "new"` sets `product = 1, new_project = 1, discussing = 0` (no chat first; the planner asks its
    questions itself).
  - `Goal` gains `design?: "new" | "existing"`, `lookCheck?: true`, `lookedAt?: number`, `fixesGoalId?: string`.
  - `approvePhases` accepts a new product once `assignRepository` has run (its `repositoryId` is no longer
    `NEW_PROJECT_ID`), and refuses a design goal whose plan fails `designProblem`. It sets `look_check = 1` on the phase
    goal made from a `sampleApp` phase, and adds to the first phase's description: "Build to the approved design in
    `design/`."
  - `startReadyPhases` does not release a phase whose previous phase has `look_check = 1 AND looked_at IS NULL`.
  - `lookedRight(goalId: string, now?: number): boolean` (false when already set or not a look-check goal).
  - `addFix(goalId: string, words: string, now?: number): Goal`: a new goal in the same repository, title
    `Fix: <goal title>` (cut to 300), the owner's words plus "Compare with `design/`." as description, provider and
    planner from the goal, `fixes_goal_id = goalId`. Refused for a goal that is not a look-check goal or was already
    looked at.
  - `cancel` of a design goal also calls `DesignStore.remove` (in the same transaction).

- [ ] **Step 1: Write the failing tests** (in `test/designs.test.ts` and `test/goals.test.ts`)
  - `seal` numbers versions 1, 2 per goal and links `goal_plans.design_version`.
  - `seal` of an incomplete pack returns null and leaves nothing staged.
  - `stage` refuses the 41st file and a total over 4 MB with `InvalidDesignError`.
  - `remove` leaves no row for the goal.
  - Migration 065 run twice leaves the same schema (follow the existing migration test pattern).
  - `create({ repositoryId: NEW_PROJECT_ID, design: "new", product: true, ... })` → `newProject: true, product: true,
    design: "new"`, `discussing` false.
  - After `assignRepository`, `approvePhases` on a new product makes the phases; phase 1 has `lookCheck: true`.
  - With phase 1 finished and `looked_at` null, `startReadyPhases()` returns `[]`; after `lookedRight`, it releases
    phase 2.
  - `addFix` makes a goal with `fixesGoalId`; a second `lookedRight` returns false.
- [ ] **Step 2: Run** `npx vitest run test/designs.test.ts test/goals.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the migration, `DesignStore` and the `GoalStore` changes.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(storage): keep design versions and the goal 1 check`.

---

### Task 4: The planner job writes, checks and uploads the pack

**Files:**
- Modify: `src/workers/execution.ts` (lease schema `plan.design`, `FACTORY_DESIGN_DIR`, collect and upload)
- Modify: `src/server/workers/api.ts` (`"design"` action), `src/storage/claims.ts` (lease carries `design`; on
  `report` ready with a plan, call `DesignStore.seal`)
- Create: `src/app/api/v1/workers/design/route.ts`
- Test: `test/worker-execution.test.ts`, `test/worker-api.test.ts`, `test/planner-agent.test.ts`

**Interfaces:**
- Consumes: `designFileProblem`, `designPackProblem`, `designProblem` (Tasks 1–2), `DesignStore.stage/seal` (Task 3).
- Produces: worker action `design` with body `{ ...leaseReference, path: designPath, data: base64 }`; HTTP 400
  `invalid_design` or 409 `design_limit` on refusal. Lease `plan.design?: "new" | "existing"`.

- [ ] **Step 1: Write the failing tests**
  - Worker, design `"new"`: the fake planner writes a valid `plan.json` and pack → one `design` post per file before
    the `report`, and the report carries the plan.
  - Pack with `<script>` → the planner is resumed with a message naming the file and "script"; the fixed pack is sent.
  - Plan without `sampleApp` → resumed with the `designProblem` text.
  - Pack still missing after the fix rounds → the job fails, no `design` posts.
  - A rerun after a reply gets the newest stored version, and the version the owner's latest message names
    (`v<N>`), written read-only under `FACTORY_DESIGN_VERSIONS/v<N>/`; the claim carries at most these two.
  - Design `"existing"` with no files in the folder → no posts, plan accepted (existing repositories without screens).
  - API: `design` post with a lease that is not a design planner → 409; a valid post stages the file; `report` ready
    seals version 1, and a staged file with a broken pack seals nothing.
- [ ] **Step 2: Run** `npx vitest run test/worker-execution.test.ts test/worker-api.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Make `FACTORY_DESIGN_DIR` with `makeAgentDirectories` next to `proof`; read files with
  `listAgentFiles` / `readAgentBytes` (the `shots` folder one level down). Check the pack inside the existing plan-fix
  loop, so a pack problem uses the same rounds (`maxPlanFixRounds`) as a plan problem. Upload after the loop and before
  `finishPlan`; a failed upload fails the job (a design with missing pages must not reach the owner). Remove the folder
  afterwards.
- [ ] **Step 4: Run** the tests. Expected: PASS. Then `node --check` is not needed (no scripts changed).
- [ ] **Step 5: Commit** `feat(worker): collect design packs from the planner`.

---

### Task 5: Serve a design version behind sign-in

**Files:**
- Create: `src/server/admin/designs.ts`, `src/app/design/[goalId]/[version]/[[...file]]/route.ts`
- Modify: `src/server/admin/api.ts` / `types.ts` / `methods.ts` (action `getDesignPage`, GET)
- Test: `test/design-pages.test.ts`

**Interfaces:**
- Consumes: `DesignStore.file` (Task 3).
- Produces: `GET /design/<goalId>/v<N>/` (serves `index.html`), `/design/<goalId>/v<N>/<path>`.

- [ ] **Step 1: Write the failing tests**
  - Signed in: `index.html` comes back `text/html; charset=utf-8` with
    `content-security-policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox`,
    `x-content-type-options: nosniff`, `cache-control: private, no-store`, `referrer-policy: no-referrer`.
  - `.md` → `text/plain; charset=utf-8`, `.json` → `application/json`, `.png` → `image/png`, all with the same policy.
  - Not signed in, a GET → 302 to `/` (the dashboard's sign-in). No JSON 401 for these pages.
  - `v0`, `vx`, an unknown goal, `../x`, a version that was removed → 404.
  - After `DesignStore.remove`, every page of the goal → 404.
- [ ] **Step 2: Run** `npx vitest run test/design-pages.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Pages may follow links only, which `sandbox` without `allow-scripts` still allows; the
  session cookie is `SameSite=Lax`, so it reaches top-level link navigations from the sandboxed page. Check that the
  route's policy is the one the browser gets, not replaced by `src/proxy.ts`; if the proxy's header is also sent, both
  apply and the sandbox still holds; write the test against the final response.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): serve design versions behind sign-in`.

---

### Task 6: Commit files to GitHub

**Files:**
- Create: `src/scm/github-commit.ts`
- Test: `test/github-commit.test.ts`

**Interfaces:**
- Produces: `export async function commitFiles(input: { owner: string; name: string; branch: string; base?: string;
  files: { path: string; bytes: Uint8Array }[]; message: string }, token: string, fetcher?: typeof fetch):
  Promise<{ sha: string }>`. With `base`, creates `branch` from `base`; without it, moves `branch` forward.
  Throws `RepositoryCreationError`-style `CommitError` with plain words.

- [ ] **Step 1: Write the failing tests** with a fake `fetcher` that records calls: one blob per file (base64), one
  tree on the base tree, one commit with the message and the parent, one ref update (or create with `base`). A 409/422
  on the ref → `CommitError`. The token is only in the `authorization` header and never in an error message.
- [ ] **Step 2: Run** `npx vitest run test/github-commit.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with the Git data API (`git/blobs`, `git/trees`, `git/commits`, `git/refs`), the same
  headers and 30 s timeout as `createGitHubRepository`.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(scm): commit a set of files through the GitHub API`.

---

### Task 7: Slack: `product new:`, the design message, replies

**Files:**
- Modify: `src/slack/handle.ts`, `src/slack/messages.ts`, `src/storage/slack.ts`
- Test: `test/slack-chat.test.ts`

**Interfaces:**
- Consumes: `GoalStore.create({ design })`, `DesignStore.latest`, `goal_plans.design_version`, `screenCount`.
- Produces: `briefMessage(pending, origin)` shows a design message when the stored plan has a design version
  (`SlackPending` gains `designVersion: number | null` and `screens: number`).

- [ ] **Step 1: Write the failing tests**
  - `product new: A calm habit tracker for runners` → a goal with `NEW_PROJECT_ID`, `design: "new"`, title from the
    first line; the reply is "Designing A calm habit tracker for runners. I'll message you when it's ready, usually in
    about 20 minutes."
  - `product sidequest: …` keeps today's behaviour and sets `design: "existing"`.
  - `help` lists `product new: what you want`.
  - With version 2 sealed: the message headline is "Design v2 for <title> is ready: brief, 5 screens, 4 goals. Open on
    your phone → <origin>/design/<goal>/v2/", the brief's first 600 characters follow, then the goals and Approve.
    Without an origin, the link line says to open the dashboard.
  - A reply in the thread goes to `goals.say` (as today); while the planner still runs, no new message is posted until
    its run finishes, and then exactly one, for the newest version (the `unposted` brief query already keys on the plan
    id: assert it).
  - Approve on the version 1 message after version 2 exists → "This was already dealt with, so nothing was changed."
- [ ] **Step 2: Run** `npx vitest run test/slack-chat.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `product new:` is matched before the repository lookup (a repository called `new` is then
  reachable as `owner/new`). The minutes estimate is a constant, 20. The design message uses `section`/`context` blocks
  as `briefMessage` does; the link is plain text Slack makes clickable.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(slack): start and show product designs`.

---

### Task 8: Approving a product

**Files:**
- Create: `src/server/product-approval.ts`
- Modify: `src/slack/handle.ts` (async approve), `src/server/slack-chat.ts` (wire it), `src/server/admin/goals.ts`
  (product approvals from the dashboard use it), `src/server/admin/runtime.ts` (share the `projects` factory)
- Test: `test/product-approval.test.ts`, `test/slack-chat.test.ts`

**Interfaces:**
- Consumes: `createGitHubRepository`, `commitFiles` (Task 6), `RepositoryStore.ensure/setDeliveryMode`,
  `LeadStore.setRepository`, `GoalStore.assignRepository/approvePhases`, `DesignStore.files/latest/remove`.
- Produces: `export async function approveProduct(deps: ProductApprovalDeps, goalId: string, plan: GoalPlan):
  Promise<{ goalIds: string[]; repository?: { owner: string; name: string } }>` where `ProductApprovalDeps = { goals,
  designs, repositories, lead, log, createRepository(r: ProjectRepository): Promise<{ owner; name; defaultBranch }>,
  commit(input): Promise<{ sha: string }> }`.

- [ ] **Step 1: Write the failing tests**
  - New product: creates the repository with `private: false` whatever the plan says; `ensure`s it; sets delivery mode
    `auto_merge`; switches the lead on; `assignRepository`; commits every file of the newest version under `design/`
    on the default branch with message `docs: add the approved design`; removes the design; `approvePhases`; returns
    the goal ids. Order matters: the repository id is saved before the commit, so a retry does not create again.
  - Retry after the commit failed: no second `createRepository`, the commit is tried again, then the rest.
  - Existing repository with a design: commits `design/` to branch `design/approved-<first 8 of goal id>` from the
    default branch and opens a pull request titled `docs: add the approved design` (through the repository's SCM
    client), removes the design, `approvePhases`.
  - Existing repository without a design: only `approvePhases`, as today.
  - Slack Approve runs it and says "Approved. Created <owner>/<name> with the design in design/. 4 goals; the first is
    being planned now."; a creation error is said in plain words and changes nothing else.
  - The lead cannot reach it: `approveProduct` is not exposed to the lead's decision handling (assert the lead apply
    path still refuses product plans, as today).
- [ ] **Step 2: Run** `npx vitest run test/product-approval.test.ts test/slack-chat.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Slack's `attempt` gets an async twin for this one action. A second Approve tap while the
  first runs is stopped by `slack.first(click:…)` as today; a tap after success finds the goal no longer a draft.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(goals): approve a product design into a new repository`.

---

### Task 9: Looks right

**Files:**
- Modify: `src/storage/slack.ts` (new kind `look`), `src/slack/messages.ts` (`lookMessage`), `src/slack/handle.ts`
  (`looks_right` click, thread replies), `src/server/slack-chat.ts`, `src/storage/goals.ts` (finished look goals)
- Test: `test/slack-chat.test.ts`

**Interfaces:**
- Consumes: `GoalStore.lookedRight/addFix` (Task 3).
- Produces: `SlackKind` gains `"look"`; pending ref `<goalId>:<n>` where `n` is the count of finished fix goals, so a
  new message is posted after each fix.

- [ ] **Step 1: Write the failing tests**
  - Goal 1 (look check) finished → one `look` message: "Goal 1 of <product> is built: <title>. Check it matches the
    design, then tap Looks right to start the next goal. Reply here with what is wrong to have it fixed." with the
    pull request links of goal 1's jobs and, with an origin, `<origin>/design/…` is **not** linked (the design is gone);
    a **Looks right** button.
  - Tap → `lookedRight`, reply "Thanks. The next goal starts now.", and phase 2 is released on the next
    `startReadyPhases`.
  - A thread reply → `addFix`; reply "I've set a goal to fix that. I'll ask again when it's done."; phase 2 still held.
  - The fix goal finishes → a second `look` message; tapping the first message's button still works only once.
  - A tap by someone other than the owner does nothing.
- [ ] **Step 2: Run** `npx vitest run test/slack-chat.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The `unposted` query gains a `look` branch: look-check goals that are finished, not looked
  at, with no message for the current ref. `settled` marks the message once `looked_at` is set.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(slack): wait for the owner's look at goal 1`.

---

### Task 10: The lead reviews screens against the design

**Files:**
- Modify: `src/lead/decision.ts` (`leadMaterial.images`), `src/server/lead-material.ts`, `src/workers/execution.ts`
  (write images for the lead), `src/lead/prompt.ts`
- Test: `test/lead-needs.test.ts` or `test/lead-prompt.test.ts`, `test/lead-worker.test.ts`

**Interfaces:**
- Produces: `leadMaterial.images: z.array(z.object({ name: proofName, data: z.string().max(1_400_000) })).max(8)
  .default([])`; the worker writes them to `<lead folder>/images/<name>`, and the prompt says: "The pull request's
  screenshots are in images/. When the checkout has design/shots/<same name>, open both and compare them. A visible
  difference the goal did not ask for is a reason to send the job back."

- [ ] **Step 1: Write the failing tests**
  - Material for a job with image proofs carries up to 8 of them (newest generation), base64, and the text no longer
    says "a picture, which is not shown here" for those.
  - A job without images → `images: []`, prompt unchanged.
  - The lead worker writes the files, the prompt names `images/`, and the files are gone after the run.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement.** Images larger than 1 MB are left out with the old note.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(lead): show the lead screenshots and design shots`.

---

### Task 11: Docs and the full check

**Files:**
- Modify: `docs/api.md` (worker `design` action, `/design/…` pages), the Slack chat page in `docs/`, `docs/worker.md`
  (`FACTORY_DESIGN_DIR`), `docs/HANDOFF.md` (design files in the map; unproven: the design stage on a real product),
  `docs/progress.md`

- [ ] **Step 1:** Write the doc changes in the docs' plain style.
- [ ] **Step 2: Run** `npm run lint && npm run typecheck && npm test && npm run build && node scripts/smoke-local.mjs`.
  Expected: all pass.
- [ ] **Step 3: Commit** `docs: describe the design stage`.
