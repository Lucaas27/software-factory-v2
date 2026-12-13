# MCP gateway, stage 2: Supabase, read-only, Claude

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Claude job on a chosen repository can read a Supabase project through the factory, without ever holding the
Supabase token, and every call is logged.

**Architecture:** A new Compose service, `gateway`, speaks MCP to the agent and to Supabase. The agent gets the
gateway's address and a pass tied to its attempt; the gateway swaps the pass for the stored token. Connections are set
up in Settings and switched on per repository.

**Tech Stack:** Node (type stripping, `node:http`, `fetch`), SQLite, Next.js, vitest, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-12-13-factory-gateway-design.md`, stage 2.

## Decisions for this stage

- Supabase only. The person gives a name, a project reference and a token; the factory builds the address
  (`https://mcp.supabase.com/mcp?project_ref=<ref>&read_only=true`). No free-form addresses until stage 3.
- Read-only twice over: `read_only=true` in the address, and the gateway passes on only these tools:
  `list_tables`, `list_extensions`, `list_migrations`, `execute_sql`, `query_logs`, `get_advisors`, `get_project_url`,
  `get_publishable_keys`, `generate_typescript_types`, `list_edge_functions`, `get_edge_function`, `search_docs`.
  A fixed list, not the server's own "read only" marks.
- `execute_sql` can read any row in that project. The Settings form says to connect a development project.

## Global Constraints

- The Supabase token exists only sealed in the database and in the gateway's memory: never in a job's environment,
  files, notes, logs, API responses or audit entries.
- Claude jobs only. Planner jobs and conflict fixes get no connections.
- Nothing is on for a repository until the person switches it on.
- Connections need sign-in on and agents running as their own user; elsewhere the API refuses to add one.
- The call log holds job, connection, tool and result, never arguments or answers. It keeps the last 5,000 rows.
- Code loaded by Node is type-strip safe; SQL only in `src/storage`. Public repository: no real project references.
- Conventional Commits. Before the pull request: `npm run lint`, `typecheck`, `test`, `build`.

## Review Focus

- The Supabase token is wrong or expired: the job runs on, the call fails with "Supabase refused the factory's
  token. Replace it in Settings.", and the log says failed. (Task 3)
- The repository is switched off, or the connection removed, while a job runs: the next call is refused. (Task 3)
- The job is stopped or its lease expires: its pass is refused at once. (Task 2, Task 3)
- The gateway restarts during a job: the same pass still works. (Task 2)
- A project reference with `&`, `/` or `?` in it must not change the address's other settings. (Task 1)

---

### Task 1: Store connections and calls

**Files:** Create `src/storage/migrations/048-connections.ts`, `src/storage/connections.ts`, `src/gateway/supabase.ts`,
`test/connections.test.ts`. Modify `src/storage/migrations/index.ts`.

**Interfaces (produces):**

```ts
// src/gateway/supabase.ts
export const projectRef: z.ZodString;                 // /^[a-z0-9]{16,40}$/
export const supabaseTools: ReadonlySet<string>;      // the twelve above
export function supabaseUrl(ref: string): string;

// src/storage/connections.ts
export type Connection = { id: string; name: string; projectRef: string; hint: string; createdAt: number };
export type ConnectionCall = { at: number; connection: string; tool: string; status: "ok" | "refused" | "failed" };
export class ConnectionStore {
  constructor(path: string, options?: { secretKey?: Buffer });
  list(): Connection[];
  add(input: { name: string; projectRef: string; token: string }): Connection;  // name: /^[a-z][a-z0-9-]{0,30}$/, unique
  remove(id: string): void;
  forRepository(repositoryId: string): Connection[];
  setForRepository(repositoryId: string, connectionIds: string[]): void;
  secret(name: string): { projectRef: string; token: string } | null;
  logCall(call: { jobId: string; generation: number; connection: string; tool: string; status: ConnectionCall["status"] }): void;
  calls(jobId: string): ConnectionCall[];             // newest first, at most 100
}
```

Tokens are sealed with `seal(key, token, "connection:" + id)`; `hint` is the last four characters.

- [ ] Write failing tests: `add` then `list` never contains the token; `secret` returns it; a second `add` with the
  same name throws; `forRepository` is empty until `setForRepository`; `remove` also clears repository choices; the
  call log never exceeds 5,000 rows; `projectRef` rejects `abc&read_only=false`, `a/b`, `a?b`;
  `supabaseUrl("a".repeat(20))` ends `&read_only=true`.
- [ ] `npx vitest run test/connections.test.ts` — FAIL, module not found.
- [ ] Implement. Tables `mcp_connections`, `repository_connections`, `mcp_calls`; migration idempotent.
- [ ] `npx vitest run test/connections.test.ts test/migrations.test.ts` — PASS.
- [ ] Commit `feat: store MCP connections and their calls`.

### Task 2: The job pass

**Files:** Create `src/gateway/pass.ts`, `test/gateway-pass.test.ts`. Modify `src/storage/claims.ts` (`Lease`, both
places a lease is built), `src/storage/connections.ts`.

**Interfaces:**

```ts
// src/gateway/pass.ts
export function jobPass(key: Buffer, attemptId: string): string;          // `${attemptId}.${hmacSHA256 base64url}`
export function attemptIdFrom(key: Buffer, pass: string): string | null;  // constant-time compare

// ConnectionStore
access(attemptId: string, now?: number): { jobId: string; generation: number; repositoryId: string } | null;
// null unless the attempt is claimed, working, waiting or verifying and its lease has not expired.

// Lease
mcp?: { pass: string; servers: string[] };
```

`mcp` is present only for a `claude` job that is neither a plan nor a conflict fix, whose repository has at least one
connection, when the claim store has a secret key.

- [ ] Write failing tests: a pass round-trips and a changed character is rejected; a Claude lease on a switched-on
  repository carries `mcp.servers: ["supabase"]`; codex, planner, conflict and switched-off leases carry none; a
  replayed claim carries the same pass; `access` is null after `transitionManually(..., "stopped")` and after the
  lease expires; a second `ConnectionStore` on the same database accepts the first's pass.
- [ ] `npx vitest run test/gateway-pass.test.ts` — FAIL.
- [ ] Implement.
- [ ] Run again — PASS, plus `test/claims.test.ts`.
- [ ] Commit `feat: give a job a pass for its connections`.

### Task 3: The gateway

**Files:** Create `src/gateway/handler.ts`, `src/gateway/server.ts`, `test/gateway.test.ts`.

**Interfaces:**

```ts
// handler.ts
export function createGateway(options: {
  connections: ConnectionStore; secretKey: Buffer; fetcher?: typeof fetch; now?: () => number;
}): (request: Request) => Promise<Response>;
// server.ts
export function startGateway(options: { databasePath: string; secretKey: Buffer; host: string; port: number }): Server;
```

Behaviour of `POST /mcp/<name>`:

- 401 without a valid pass; 404 unless `<name>` is switched on for the attempt's repository (checked on every call).
- One JSON-RPC message, at most 1 MB; arrays are 400. Allowed methods: `initialize`, `notifications/initialized`,
  `notifications/cancelled`, `ping`, `tools/list`, `tools/call`. Anything else gets JSON-RPC error -32601.
- Upstream headers are only: `Accept: application/json, text/event-stream`, `Content-Type`, the stored
  `Authorization: Bearer`, and the agent's `Mcp-Session-Id` and `MCP-Protocol-Version`. `redirect: "error"`, 120 s limit.
- `initialize`: send empty client `capabilities`; return only `capabilities.tools`.
- `tools/list`: keep only `supabaseTools`. `tools/call` for another tool: error -32602, nothing sent, logged refused.
- Always answer the agent with `application/json`: from an SSE reply take the message with the request's id. At most 8 MB.
- Upstream 401 or 403: error "Supabase refused the factory's token. Replace it in Settings."; other failures: "Supabase
  did not answer." Upstream bodies are never put in these messages.
- Every `tools/call` is logged ok, refused or failed (a result with `isError` is failed).

`GET` is 405. `DELETE` is forwarded with the session id.

- [ ] Write failing tests with a fake `fetcher`, one per bullet above and per Review Focus line for Task 3, plus: the
  token appears in no response; the agent's own `Authorization` and cookies are not forwarded.
- [ ] `npx vitest run test/gateway.test.ts` — FAIL.
- [ ] Implement. `server.ts` adapts `node:http` to the handler and listens.
- [ ] Run again — PASS.
- [ ] Commit `feat: add the MCP gateway`.

### Task 4: Run it in Compose

**Files:** Modify `scripts/local.mjs` (`--gateway`: the same key and database setup, no Next build, no worker; calls
`startGateway` on `FACTORY_HOST`, port 3100), `compose.yaml` (service `gateway`: the app image, `factory-data` only, no
published port, depends on `factory` healthy; `FACTORY_GATEWAY_URL: http://gateway:3100` on `worker`), `.env.example`,
`test/compose.test.ts`.

- [ ] Add failing assertions: `gateway` publishes no port and mounts neither `factory-agent` nor `factory-home`; the
  worker has `FACTORY_GATEWAY_URL`.
- [ ] `npx vitest run test/compose.test.ts` — FAIL, then implement — PASS.
- [ ] `docker compose -p factory-check up -d --build prepare factory gateway` on a throwaway project with its own
  volumes and `PORT=3999`; expect `POST http://gateway:3100/mcp/x` from inside it to answer 401. Then `down -v`.
- [ ] Commit `feat: run the gateway as its own service`.

### Task 5: Hand the connection to Claude

**Files:** Modify `src/agents/runner.ts`, `src/workers/execution.ts`, `src/workers/local.ts`,
`src/server/workers/api.ts` if it shapes the lease; `test/agents-runner.test.ts`, `test/worker-execution.test.ts`.

**Interfaces:** `RunnerConfiguration.mcp?: { configFile: string; servers: string[] }`;
`WorkerExecutionOptions.gatewayUrl?: string` (from `FACTORY_GATEWAY_URL`).

For Claude the runner adds `--mcp-config <configFile> --strict-mcp-config --allowedTools mcp__a,mcp__b` and requires
those flags in `--help`. The worker writes `<factory directory>/mcp.json` with `writeAgentFile`:
`{"mcpServers":{"<name>":{"type":"http","url":"<gatewayUrl>/mcp/<name>","headers":{"Authorization":"Bearer <pass>"}}}}`,
adds one prompt line naming the connections as read-only, and masks the pass like a secret in notes and reports.

- [ ] Write failing tests: the three flags and the file's content for a lease with `mcp`; none without it, or without
  `gatewayUrl`; a resumed run keeps them; the pass written to a progress note comes out masked.
- [ ] Run the two files — FAIL, implement — PASS.
- [ ] Check against the real CLI: `claude --help` lists all three flags.
- [ ] Commit `feat: connect Claude jobs to the gateway`.

### Task 6: Dashboard

**Files:** Create `src/server/admin/connections.ts`, `src/app/api/v1/connections/route.ts`,
`src/app/api/v1/connections/[id]/route.ts`, a repository route beside the repository secrets one,
`src/app/api/v1/jobs/[id]/calls/route.ts`, `src/components/settings/connections-card.tsx`,
`test/connections-api.test.ts`. Modify `src/server/admin/{api,types,methods,runtime}.ts`, `settings-page.tsx`,
`repositories-page.tsx`, `job-actions.tsx`, `docs/{api,architecture,worker,progress}.md`.

**Interfaces:** actions `listConnections`, `addConnection`, `removeConnection`, `getRepositoryConnections`,
`setRepositoryConnections`, `listJobCalls`.

- Settings card "Connections": name, project reference, token (password field), with "Use a development project, not
  production: a job can read any row in it." A removal asks first.
- Repository card: one switch per connection, all off at first.
- Job sheet: "Connection calls" (time, connection, tool, result), shown only when there are any.
- Adding, removing and switching write audit entries without the token.

- [ ] Write failing API tests: needs a session and same origin; 409 in local mode or without an agent user; the token
  is in no response or audit entry; an unknown connection id is 404.
- [ ] Run — FAIL, implement — PASS. Component tests for the card as the other settings cards have.
- [ ] Screenshot Settings and Repositories at phone width and look at them.
- [ ] Commit `feat: set up connections in the dashboard`.

### Task 7: Ship and prove it

- [ ] All four checks, pull request, merge when green, back up, deploy.
- [ ] `check-isolation.mjs` passes; extend it: a slot cannot read another's `mcp.json`.
- [ ] With the person's token and development project: a job asks for the table list and gets it; a request to create
  a table is refused; the job sheet shows both calls; the token is in no file under `/agent` and in no log.
