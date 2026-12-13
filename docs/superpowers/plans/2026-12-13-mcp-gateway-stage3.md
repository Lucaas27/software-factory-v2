# MCP gateway, stage 3: any server, browser sign-in, per-tool choice, all three agents

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The person connects any remote MCP server, signs in by pasting a token or in the browser, ticks the tools each
repository may use, and Claude, Codex and Copilot jobs use them without seeing a credential.

**Architecture:** A connection becomes an address plus a sign-in instead of a Supabase project. The gateway passes on
only the tools ticked for the job's repository. Everything that fetches a person-given address goes through one guarded
fetch.

**Tech Stack:** Node (type stripping, `node:https`, `node:dns`), SQLite, Next.js, vitest, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-12-13-factory-gateway-design.md`, stage 3.

## Three parts, each merged and deployed on its own

- **A (tasks 1-4):** any server with a pasted token or none, per-tool choice, changes allowed when ticked.
- **B (tasks 5-6):** browser sign-in (OAuth).
- **C (task 7):** Codex and Copilot.

## Decisions for this stage

- A tool is off until ticked, including one the server adds later. "Read only" marks only pre-fill the form.
- A ticked tool may change things. Supabase connections keep an "Allow changes" switch, off by default, which removes
  `read_only=true` from the address.
- Existing connections and repository choices keep working unchanged: the twelve reading tools, read-only.
- A server that offers one "run anything" tool (Cloudflare's `execute`) cannot be limited per tool. The form says so;
  the token's own permissions are the limit there. `?codemode=false` in its address gives one tool per operation.
- Sign-in by OAuth uses dynamic client registration. Client ID metadata documents would need the server to fetch a file
  from the factory, which the sign-in in front of it blocks. Servers without registration take a pasted token.

## Global Constraints

- Tokens, refresh tokens and client secrets exist only sealed in the database and in the memory of the gateway and
  dashboard: never in a job's environment, files, notes, logs, API responses or audit entries.
- Every request to a person-given or server-given address: HTTPS, no user info, no redirects, and the address actually
  connected to must be public (checked at connect time, not before).
- One server's token is never sent to another address. Changing a connection's address removes its sign-in.
- Only tools are passed on. Planner jobs and conflict fixes get no connections.
- The call log holds job, connection, tool and result, never arguments or answers.
- Connections need sign-in on and agents running as their own user.
- Code loaded by Node is type-strip safe; SQL only in `src/storage`; no new runtime dependency without saying why.
- Conventional Commits. Before each pull request: `npm run lint`, `typecheck`, `test`, `build`.

## Review Focus

- A server name resolves to a public address when checked and a private one when connected: refused. (Task 1)
- A server lists thousands of tools, or a huge description: the list is cut at 500 tools, text shortened. (Task 2)
- A ticked tool disappears or is renamed on the server: the call fails with a clear message; nothing else is allowed in
  its place. (Task 3)
- Two jobs call at once with an expired OAuth token: one refresh, both succeed, the new refresh token is kept. (Task 5)
- The sign-in is revoked at the service: calls fail with "sign in again", Settings shows it, the job log says so. (Task 5)

---

### Task 1: The guarded fetch

**Files:** Create `src/gateway/remote.ts`, `test/gateway-remote.test.ts`.

**Interfaces:** `publicAddress(ip: string): boolean`; `remoteFetch(url, init, options?): Promise<Response>` with the
`fetch` shape the gateway already takes, built on `node:https` with a `lookup` that fails for a non-public address.

- [ ] Tests: loopback, private, link-local (the cloud metadata address), unique-local, IPv4-mapped IPv6 and
  `0.0.0.0` are not public; `http:`, user info and a redirect are refused; a lookup answering a private address refuses
  before anything is sent; a public one is connected to exactly that address.
- [ ] RED, implement, GREEN. Commit `feat: reach outside servers only at public addresses`.

### Task 2: A connection is an address

**Files:** Create `src/storage/migrations/049-remote-connections.ts`. Modify `src/storage/connections.ts`,
`src/gateway/supabase.ts`, `src/server/admin/connections.ts`, `connections-card.tsx`, tests.

**Interfaces:** `Connection = { id, name, kind: "supabase" | "custom", url, auth: "token" | "none" | "oauth",
allowChanges, tools: ToolInfo[], hint, createdAt }`; `ToolInfo = { name, description, readOnly }`;
`secret(name) => { url, token: string | null }`; `saveTools(id, tools)`; `forRepository(id) => (Connection & { allowed:
string[] })[]`; `setForRepository(id, choices: { connectionId, tools: string[] }[])`;
`listTools(connection, fetcher) => ToolInfo[]` (initialize, then `tools/list` with every page).

The dashboard reads the tool list when a connection is added and on "Refresh tools". A failure saves the connection and
says why.

- [ ] Tests: migration keeps the Supabase row working and gives each switched-on repository the twelve tools; a custom
  `https` address is accepted and `http`, private literals and user info are 400; the tool list follows pagination, cuts
  at 500 and shortens descriptions to 300 characters; no response holds the token.
- [ ] RED, implement, GREEN. Commit `feat: connect any MCP server`.

### Task 3: Only the ticked tools

**Files:** Modify `src/gateway/handler.ts`, `server.ts`, `repository-connections.tsx`, the repository connections
route, tests.

- The allow-list is the repository's ticked names, read on every call; `tools/list` shows only those.
- Messages name the connection: "<name> refused the factory's sign-in. Replace it in Settings."
- With it, the smaller gaps left by stage 2: at most 8 requests in flight per attempt; "The answer is too large; ask for
  less."; a tool name that is not a string is refused and logged; turning sign-in off stops the gateway serving.
- The repository form: one switch per tool, "tick the reading tools" shortcut, unticked by default, and a warning
  beside any tool not marked read-only.

- [ ] Tests for each bullet and for a tool renamed on the server.
- [ ] RED, implement, GREEN. Commit `feat: choose which tools each repository may use`.

### Task 4: Ship part A

- [ ] Checks, one fresh review of the branch, fixes, pull request, merge, back up, deploy, verify as for stage 2.
- [ ] Live: the Supabase connection still reads; a Cloudflare API token at `https://mcp.cloudflare.com/mcp` lists tools
  and a ticked one answers.

### Task 5: Browser sign-in

**Files:** Create `src/gateway/oauth.ts`, `src/app/api/v1/connections/[id]/sign-in/route.ts`,
`src/app/api/v1/connections/oauth/callback/route.ts`, migration 050, `test/gateway-oauth.test.ts`.

**Interfaces:** `discover(serverUrl) => { authorizationEndpoint, tokenEndpoint, registrationEndpoint, resource, scopes }`;
`register(metadata, redirectUri)`; `authorizeUrl(flow)`; `exchange(flow, code)`; `accessToken(connectionId) => string`
(refreshes when under a minute is left; one refresh at a time across both processes by a compare-and-set in the database).

Follows the MCP authorization spec (2025-11-25): protected resource metadata from `WWW-Authenticate` or the well-known
paths, then authorization server metadata; PKCE `S256`, refusing a server that does not offer it; `resource` on both
requests; `state` single-use, bound to the person's session, ten minutes. Redirect address:
`${FACTORY_PUBLIC_ORIGIN}/api/v1/connections/oauth/callback`.

- [ ] Tests with a fake authorization server, one per sentence above and per Review Focus line for this task, plus: a
  wrong or reused `state` changes nothing; no token appears in any response, log or audit entry.
- [ ] RED, implement, GREEN. Commit `feat: sign a connection in through the browser`.

### Task 6: Ship part B

- [ ] As task 4. Live: sign in to Supabase by browser; a job reads; the token still works after it has expired once.

### Task 7: Codex and Copilot

**Files:** Modify `src/agents/runner.ts`, `src/workers/execution.ts`, `src/storage/claims.ts`, tests, docs.

- Claude: as now. Codex: `-c mcp_servers.<name>.url=...` and `bearer_token_env_var=FACTORY_GATEWAY_PASS`, with that
  variable kept out of the agent's shell commands. Copilot: `--additional-mcp-config @<mcp.json>` and
  `--disable-builtin-mcps` unchanged from today's behaviour.
- [ ] First a throwaway check like stage 2's: each real CLI in the image against the gateway with a stand-in model and
  server. It must connect, see only the ticked tools and call one without a prompt. An agent that cannot goes without
  connections, and the dashboard says so.
- [ ] Tests for the arguments, files and masking per agent. RED, implement, GREEN.
- [ ] Ship as task 4. Live: one Codex and one Copilot job (both need signing in first).
