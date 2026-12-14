# Protected Secrets (Gateway Stage 4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A secret marked "kept by the factory" never reaches a job; the job gets a stand-in that the gateway swaps for the real value on calls to that secret's hosts.

**Architecture:** The gateway service gets a second listener (port 3101), a forwarding proxy that opens TLS only for hosts of the job's protected secrets and tunnels everything else. The claim hands the worker stand-ins plus the factory's certificate; the worker points the agent and the checks at the proxy.

**Tech Stack:** Node 24 (`node:http`, `node:tls`, `node:https`), the `openssl` command for certificates, SQLite, zod, vitest, React.

**Spec:** `docs/superpowers/specs/2026-12-13-factory-gateway-design.md` ("Protected secrets" and "Throwaway test results")

## Global Constraints

- No new npm dependencies.
- The job gets a stand-in with the same prefix, length and character set.
- A stand-in is swapped only for that secret's hosts, in request headers (including basic authentication). Request bodies only when ticked for that secret.
- Real values in responses are replaced with the stand-in.
- Nothing ever falls back to handing out the real value.
- The proxy serves only requests carrying a job pass, and refuses the machine itself, private addresses and other services of the factory.
- The certificate's private key stays in the data folder, out of the agents' reach.
- Protection needs sign-in on and agents as their own user (`connectionsAllowed`, the gateway's `enabled`).
- Existing secrets keep working unchanged until switched.
- Logs carry job, secret name, method, host and status; never values, paths, queries or bodies.
- Suggested hosts: `CLOUDFLARE_API_TOKEN` → `api.cloudflare.com`; `SUPABASE_ACCESS_TOKEN` → `api.supabase.com`.
- Claude, Codex and Copilot jobs all get protected secrets (owner, 2026-12-14). Codex and Copilot are not yet tested.
- Commits and branch: conventional names (branch `feat/protected-secrets`). Before each commit: `npm run lint && npm run typecheck && npm test`.

## Decisions the spec leaves open (for the owner to check)

- A job whose own model traffic goes to one of a secret's hosts is not given that secret (the proxy is bypassed there), and says why.
- A protected value must be at least 8 characters.
- Hosts are exact names (no wildcards, no IP addresses, port 443 only), at most 5 per secret.
- Without the certificate or `FACTORY_PROXY_URL`, a protected secret is withheld or simply does not work.
- Uses are listed with the job's connection calls, counted apart, 500 per attempt.

## Review Focus

- CONNECT to `127.0.0.1`, `169.254.169.254`, `factory:3000` or a name that resolves to a private address → 403 (Task 4).
- A request inside an opened connection with a `Host` header naming another site → sent with the secret's host (Task 4).
- A real value split across two response chunks → still replaced (Task 4).
- Saving a new value for a protected secret without saying where it goes (the secret-request screen) → stays protected (Task 2).
- The attempt ends while the job holds an open connection → the next request on it is refused (Task 4).

---

### Task 1: Protection rules and stand-ins

**Files:**
- Create: `src/secrets/protect.ts`
- Test: `test/protect.test.ts`

**Interfaces:**
- Produces:
  - `type Protection = { hosts: string[]; inBody: boolean }`
  - `protectedHosts: z.ZodType<string[]>` (1 to 5 hosts)
  - `minProtectedLength = 8`
  - `suggestedProtection(name: string): Protection | null`
  - `standInFor(key: Buffer, scope: string, name: string, value: string): string`
  - `modelHosts: Record<AgentProvider, string[]>` — claude: `.anthropic.com`, `.claude.ai`, `.claude.com`; codex: `.openai.com`, `.chatgpt.com`; copilot: `.githubcopilot.com`, `api.github.com`, `github.com` (a leading dot matches subdomains, as in `NO_PROXY`)
  - `usesModelHost(provider: AgentProvider, hosts: string[]): boolean`

- [ ] **Step 1: Write the failing test**

```ts
test("a stand-in has the value's prefix, length and character set", () => {
  const value = `sbp_${"0123456789abcdef".repeat(2)}01234567`;
  const standIn = standInFor(key, "attempt-1", "SUPABASE_ACCESS_TOKEN", value);
  expect(standIn).toMatch(/^sbp_[0-9a-f]{40}$/);
  expect(standIn).not.toBe(value);
  expect(standInFor(key, "attempt-1", "SUPABASE_ACCESS_TOKEN", value)).toBe(standIn);
  expect(standInFor(key, "attempt-2", "SUPABASE_ACCESS_TOKEN", value)).not.toBe(standIn);
  expect(standInFor(key, "a", "N", "Ab1-Cd2_efgh")).toMatch(/^[A-Z][a-z]\d-[A-Z][a-z]\d_[a-z]{4}$/);
});

test("hosts are exact public names", () => {
  expect(protectedHosts.parse(["API.Cloudflare.com"])).toEqual(["api.cloudflare.com"]);
  expect(usesModelHost("codex", ["api.openai.com"])).toBe(true);
  expect(usesModelHost("claude", ["api.openai.com"])).toBe(false);
  for (const bad of ["127.0.0.1", "localhost", "*.supabase.co", "https://api.supabase.com", "api.supabase.com:443",
    "gateway"]) {
    expect(protectedHosts.safeParse([bad]).success, bad).toBe(false);
  }
});

test("known names suggest their host", () => {
  expect(suggestedProtection("CLOUDFLARE_API_TOKEN")).toEqual({ hosts: ["api.cloudflare.com"], inBody: false });
  expect(suggestedProtection("DATABASE_URL")).toBeNull();
});
```

- [ ] **Step 2:** Run `npx vitest run test/protect.test.ts` — Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Stand-in: a byte stream from `HMAC-SHA256(key, "stand-in:<scope>:<name>:<value>:<counter>")`. Keep the prefix: `/^[A-Za-z]{1,10}[_-]/` (empty if none). For the rest, if it matches `/^[0-9a-f]+$/` draw from hex; otherwise replace each lower-case letter, upper-case letter and digit from its own class and keep other characters.
- [ ] **Step 4:** Run the test — Expected: PASS.
- [ ] **Step 5:** Commit `feat: add the rules for secrets kept by the factory`.

### Task 2: Storage

**Files:**
- Create: `src/storage/migrations/052-protected-secrets.ts`, `src/storage/environment.ts`
- Modify: `src/storage/migrations/index.ts`, `src/storage/repository-secrets.ts`, `src/storage/jobs.ts` (`storeEnvironment`), `src/secrets/env.ts`
- Test: `test/repository-secrets.test.ts`, `test/job-environment.test.ts`

**Interfaces:**
- Consumes: `Protection`, `protectedHosts`, `minProtectedLength`.
- Produces:
  - Columns `hosts TEXT` (JSON array; NULL = given to the agent) and `in_body INTEGER NOT NULL DEFAULT 0` on `repository_secrets` and `job_environment`.
  - `RepositorySecretStore.set(repositoryId, name, value, protection?: Protection | null): string[]` — `undefined` keeps what was there, `null` gives it to the agent.
  - `RepositorySecretStore.protections(repositoryId): Record<string, Protection>`
  - `jobEnvironmentInput` entries gain optional `hosts` and `inBody`.
  - `openEnvironment(db, key: Buffer | undefined, jobId: string): { name: string; value: string; protection: Protection | null; fromRepository: boolean }[]` in `environment.ts`: repository secrets, then the job's variables over them (a job variable's own protection applies).

- [ ] **Step 1: Write the failing tests**

```ts
test("saving a new value keeps a secret protected unless told otherwise", () => {
  const { secrets, repository } = fixture();
  const kept = { hosts: ["api.cloudflare.com"], inBody: false };
  secrets.set(repository.id, "CLOUDFLARE_API_TOKEN", "a".repeat(40), kept);
  secrets.set(repository.id, "CLOUDFLARE_API_TOKEN", "b".repeat(40));
  expect(secrets.protections(repository.id)).toEqual({ CLOUDFLARE_API_TOKEN: kept });
  secrets.set(repository.id, "CLOUDFLARE_API_TOKEN", "c".repeat(40), null);
  expect(secrets.protections(repository.id)).toEqual({});
});

test("a value too short to protect is refused", () => {
  const { secrets, repository } = fixture();
  expect(() => secrets.set(repository.id, "PIN", "1234", { hosts: ["api.example.com"], inBody: false })).toThrow();
});

test("a job's own variable replaces a protected repository secret, protection and all", () => {
  // repository TOKEN protected; job TOKEN unprotected
  expect(openEnvironment(db, key, job.id)).toEqual([
    { name: "TOKEN", value: "job-value-123", protection: null, fromRepository: false },
  ]);
});
```

- [ ] **Step 2:** Run `npx vitest run test/repository-secrets.test.ts test/job-environment.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the migration (version 52, name `protected-secrets`, `ALTER TABLE ... ADD COLUMN`), the store changes and `openEnvironment`. Sealing contexts stay as they are.
- [ ] **Step 4:** Run the tests and `test/migrations.test.ts` — Expected: PASS.
- [ ] **Step 5:** Commit `feat: store where a protected secret may be sent`.

### Task 3: The factory's certificate

**Files:**
- Create: `src/gateway/authority.ts`
- Test: `test/gateway-authority.test.ts`

**Interfaces:**
- Produces:
  - `ensureAuthority(directory: string): void` — writes `ca.key` (0600) and `ca.pem` once; leaves existing ones.
  - `authorityCertificate(directory: string): string | null`
  - `contextFor(directory: string, host: string): Promise<tls.SecureContext>` — signs a certificate for `host`, cached in memory.

- [ ] **Step 1: Write the failing test**

```ts
test("signs a certificate that the authority's certificate verifies", async () => {
  ensureAuthority(dir);
  const first = authorityCertificate(dir);
  ensureAuthority(dir);
  expect(authorityCertificate(dir)).toBe(first);
  expect(statSync(join(dir, "ca.key")).mode & 0o777).toBe(0o600);
  // A TLS server using contextFor(dir, "api.cloudflare.com") and a client with ca: first,
  // servername: "api.cloudflare.com" reports authorized === true.
  expect(socket.authorized).toBe(true);
});
```

- [ ] **Step 2:** Run `npx vitest run test/gateway-authority.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** with `openssl` via `execFileSync`/`execFile`. CA: `basicConstraints=critical,CA:TRUE`, `keyUsage=critical,keyCertSign,cRLSign`, 3650 days. Leaf: `subjectAltName=DNS:<host>`, `extendedKeyUsage=serverAuth`, `authorityKeyIdentifier=keyid`, 90 days, one leaf key per process.
- [ ] **Step 4:** Run the test — Expected: PASS.
- [ ] **Step 5:** Commit `feat: give the factory a certificate authority for its proxy`.

### Task 4: The proxy

**Files:**
- Create: `src/gateway/swap.ts`, `src/gateway/proxy.ts`, `src/storage/protected.ts`
- Modify: `src/gateway/remote.ts` (export nothing new; reuse `publicAddress`, `guardedLookup`), `src/storage/connections.ts` (`callsMade` counts only lower-case connection names)
- Test: `test/gateway-proxy.test.ts`

**Interfaces:**
- Consumes: `openEnvironment`, `standInFor`, `attemptIdFrom`, `contextFor`, `guardedLookup`, `publicAddress`.
- Produces:
  - `type Swap = { name: string; standIn: string; real: string; hosts: string[]; inBody: boolean }`
  - `class ProtectedStore { constructor(path: string, options: { secretKey: Buffer }); access(attemptId: string, now: number): { jobId: string; generation: number; swaps: Swap[] } | null; log(call: { jobId: string; generation: number; name: string; request: string; status: "ok" | "refused" | "failed" }): void; close(): void }` — `access` is null unless the attempt is active with a live lease (same rule as `ConnectionStore.access`). Stand-ins use the attempt id as scope. `log` writes to `mcp_calls` (connection = name, tool = request), at most 500 such rows per attempt.
  - `createProxy(options: { store: ProtectedStore; secretKey: Buffer; authorityDirectory: string; enabled?: boolean; now?: () => number; connect?: (host: string, port: number) => net.Socket; request?: typeof https.request }): http.Server` — `connect` and `request` are the only way tests reach local servers.

Behaviour:
- Pass: `Proxy-Authorization: Basic base64("job:" + jobPass)`; otherwise 407 with `Proxy-Authenticate: Basic`.
- Only `CONNECT host:443`. Other methods and ports: 403. IP literals are checked with `publicAddress`; names connect through `guardedLookup`.
- A host in no swap's `hosts`: tunnel untouched, not logged.
- Otherwise terminate TLS (ALPN `http/1.1`), and on **each request** call `access` again. Upstream: the CONNECT host, `Host` rewritten to it, `accept-encoding: identity`, `range` and `proxy-authorization` removed, `Upgrade` requests answered 501.
- Headers: swap stand-ins of swaps whose hosts include this one, also inside decoded `Basic` credentials. Bodies: only for `inBody` swaps; buffer up to 10 MB (413 past it), set `content-length`.
- Responses: replace real values (and the swapped `Basic` credential) in headers and in a streaming body that holds back `longest - 1` bytes between chunks. A response with a `content-encoding` other than identity: 502.
- Upstream failure or `enabled: false`: an error (502 / 503), never a retry with anything else.

- [ ] **Step 1: Write the failing tests** (a local HTTPS server stands in for the service, reached through `request`; a local TCP server through `connect`)

```ts
test("the stand-in becomes the real value only for the secret's host", async () => {
  expect((await through(proxy, "api.cloudflare.com", bearer(standIn))).seen.authorization).toBe(`Bearer ${real}`);
  expect(await tunnelled(proxy, "other.example.com", standIn)).toContain(standIn);
});
test("basic authentication is swapped too", ...); // decoded upstream value ends with `:${real}`
test("a body is swapped only when the secret is ticked for it", ...); // inBody false: standIn arrives; true: real, correct content-length
test("an echoed real value comes back as the stand-in, even split across chunks", ...);
  // upstream writes real.slice(0, 5), then real.slice(5); client body === standIn; upstream echo header also replaced
test("no pass, a wrong pass or an ended attempt is refused", ...); // 407; after the attempt fails, a second request on the open connection gets 403
test("private and local addresses are refused", ...); // 127.0.0.1, 169.254.169.254, factory:3000, port 80 → 403
test("the Host header cannot name another site", ...); // send Host: evil.example.com → upstream sees api.cloudflare.com
test("each use is logged without values or paths", () => {
  expect(rows).toEqual([{ connection: "CLOUDFLARE_API_TOKEN", tool: "GET api.cloudflare.com", status: "ok" }]);
});
test("proxy rows do not use up the job's connection calls", ...); // 500 proxy rows, callsMade === 0
```

- [ ] **Step 2:** Run `npx vitest run test/gateway-proxy.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `swap.ts` (pure header, body and stream replacement), `protected.ts`, `proxy.ts`. Hand the TLS socket to an inner `http.Server` with `server.emit("connection", socket)`.
- [ ] **Step 4:** Run the test and `test/gateway.test.ts` — Expected: PASS.
- [ ] **Step 5:** Commit `feat: add the proxy that swaps stand-ins for protected secrets`.

### Task 5: Claims hand out stand-ins

**Files:**
- Modify: `src/storage/claims.ts` (`environmentFor`, `secretNamesFor`, both lease builds, `answerForCredential`, `appendNotes` masking keeps real values), its constructor gains `authorityDirectory?: string`; `src/server/workers/runtime.ts` passes `<data dir>/proxy`
- Test: `test/claims.test.ts`

**Interfaces:**
- Consumes: `openEnvironment`, `standInFor`, `authorityCertificate`, `jobPass`, `usesModelHost`.
- Produces on `Lease` and on the answer:
  - `environment` / `secretNames` — stand-ins in place of protected values
  - `proxy?: { pass: string; certificate: string }` — present when at least one stand-in is in `environment`
  - `withheld?: string[]` — protected names left out

- [ ] **Step 1: Write the failing tests**

```ts
test.each(["claude", "codex", "copilot"])("a %s job gets a stand-in and the certificate, never the value", (provider) => {
  expect(lease.environment.CLOUDFLARE_API_TOKEN).not.toBe(real);
  expect(lease.environment.CLOUDFLARE_API_TOKEN).toHaveLength(real.length);
  expect(lease.proxy).toEqual({ pass: jobPass(key, lease.attemptId), certificate });
  expect(JSON.stringify(lease)).not.toContain(real);
});
test("a secret for the job's own model host is withheld", () => {
  // codex job, secret OPENAI_APP_KEY protected for api.openai.com
  expect(lease.environment).toEqual({});
  expect(lease.withheld).toEqual(["OPENAI_APP_KEY"]);
});
test("without a certificate a protected secret is withheld", ...);
test("a replayed claim and an answered request give the same stand-in", ...); // answer also carries proxy
```

- [ ] **Step 2:** Run `npx vitest run test/claims.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** One private method returns `{ environment, secretNames, proxy?, withheld? }` for `(jobId, attemptId, provider)` and all three call sites spread it.
- [ ] **Step 4:** Run `test/claims.test.ts test/worker-api.test.ts test/repository-secrets.test.ts` — Expected: PASS.
- [ ] **Step 5:** Commit `feat: hand jobs stand-ins for protected secrets`.

### Task 6: The worker points jobs at the proxy

**Files:**
- Create: `src/workers/proxy-environment.ts`
- Modify: `src/workers/execution.ts` (lease and heartbeat schemas, `jobSecrets`, `config.env`, `runCheck` environment, the answered-question path), `src/workers/local.ts` (`FACTORY_PROXY_URL` → `proxyUrl`)
- Test: `test/worker-execution.test.ts`

**Interfaces:**
- Consumes: `Lease.proxy`, `Lease.withheld`, `modelHosts`, `writeAgentFile`, `codexSandbox`'s `shell_environment_policy` (`src/agents/runner.ts`), which must leave these variables in.
- Produces: `WorkerExecutionOptions.proxyUrl?: string`; `proxyEnvironment(options: { provider: AgentProvider; proxyUrl: string; pass: string; certificatePath: string; bundlePath: string; gatewayUrl?: string }): Record<string, string>` returning:
  - `HTTPS_PROXY`, `https_proxy`: `proxyUrl` with `job:<pass>@`
  - `NO_PROXY`, `no_proxy`: `localhost,127.0.0.1,<gateway host>,` + `modelHosts[provider]`
  - `NODE_EXTRA_CA_CERTS`: certificatePath; `NODE_USE_ENV_PROXY`: `1`
  - `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO`: bundlePath (system certificates plus the factory's)

The worker writes both files in the job's factory folder. The proxy variables are kept apart from `lease.environment` (so file paths are not masked), are merged over it for the agent and the checks, and the URL with the pass joins `jobSecrets()`.

- [ ] **Step 1: Write the failing tests**

```ts
test.each(["claude", "codex", "copilot"])("a %s agent and its checks are sent through the proxy", (provider) => {
  expect(started.env.HTTPS_PROXY).toBe(`http://job:${pass}@gateway:3101`);
  expect(started.env.NO_PROXY).toContain(modelHosts[provider][0]);
  expect(started.env.NO_PROXY).toContain("gateway");
  expect(readFileSync(started.env.SSL_CERT_FILE!, "utf8")).toContain(certificate);
  expect(checked.environment.HTTPS_PROXY).toBe(started.env.HTTPS_PROXY);
});
test("a job without protected secrets gets no proxy", () => expect(started.env.HTTPS_PROXY).toBeUndefined());
test("the pass is masked and a withheld secret is named", ...);
  // notes contain no pass; a note says "OPENAI_APP_KEY is kept by the factory and cannot be used in a Codex job: Codex itself connects to that site."
```

- [ ] **Step 2:** Run `npx vitest run test/worker-execution.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** System certificates are read from `/etc/ssl/certs/ca-certificates.crt`, or from the path a test passes; a missing file leaves the bundle with the factory's certificate only.
- [ ] **Step 4:** Run the test — Expected: PASS.
- [ ] **Step 5:** Commit `feat: run jobs with protected secrets through the proxy`.

### Task 7: Start the proxy

**Files:**
- Modify: `scripts/local.mjs`, `src/gateway/server.ts`, `compose.yaml`, `README.md`
- Test: `test/compose.test.ts`

**Interfaces:**
- Consumes: `ensureAuthority`, `createProxy`, `ProtectedStore`.
- Produces: `local.mjs` calls `ensureAuthority(join(dataDir, "proxy"))` unless `--worker` or `--gateway`; `startGateway` takes `proxyPort?: number` and `authorityDirectory?: string` and returns a server whose `close` closes both; `--gateway` listens on 3100 and 3101; worker env `FACTORY_PROXY_URL: http://gateway:3101`.

- [ ] **Step 1: Write the failing test** — in `compose.test.ts`: `expect(services.worker!.environment?.FACTORY_PROXY_URL).toBe("http://gateway:3101")` and `expect(gateway.ports).toBeUndefined()`.
- [ ] **Step 2:** Run `npx vitest run test/compose.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement,** and add a README section: what "kept by the factory" does, which tools were tested, what it cannot protect (spec's list).
- [ ] **Step 4:** Run `npm test && npm run build` — Expected: PASS.
- [ ] **Step 5:** Commit `feat: start the secrets proxy with the gateway`.

### Task 8: Dashboard

**Files:**
- Modify: `src/server/admin/repositories.ts`, `src/server/admin/jobs.ts`, `src/components/dashboard/api.ts`, `src/components/pages/repository-secrets.tsx`, `src/components/dashboard/environment-fields.tsx`, `src/components/job-actions/job-question.tsx`
- Create: `src/components/dashboard/protection-fields.tsx`
- Test: `test/repository-secrets.test.ts`, `test/dashboard-workspace.test.tsx`

**Interfaces:**
- Consumes: `protectedHosts`, `suggestedProtection`, `RepositorySecretStore.protections`.
- Produces:
  - PUT secret body `{ name, value, hosts?: string[] | null, inBody?: boolean }`; every secrets response is `{ names, protections }`. Asking for hosts when `!connectionsAllowed` → 409 `protection_unavailable`, "Keeping a secret in the factory needs sign-in switched on and agents running as their own user". Job environment input gets the same rule.
  - `ProtectionFields({ name, value, onChange }: { name: string; value: Protection | null; onChange: (value: Protection | null) => void })`, used on all three screens; a known name starts as "kept by the factory".

Copy: choices "Given to the agent" and "Kept by the factory"; host field label "Sites it may be sent to"; box "Also swap it inside request bodies", with help text "Needed to upload a key to a service. An agent that sets out to can then get the value back."; note under "Kept by the factory": "The job sees a stand-in. Not for database passwords, signing keys or AWS keys, which are not sent as they are."

- [ ] **Step 1: Write the failing tests** — API: PUT with hosts returns them in `protections`; 409 when not allowed; the activity log says `Set CLOUDFLARE_API_TOKEN for acme/app (kept by the factory: api.cloudflare.com)`. UI: typing `CLOUDFLARE_API_TOKEN` selects "Kept by the factory" with `api.cloudflare.com`; a saved protected secret's row shows its host.
- [ ] **Step 2:** Run `npx vitest run test/repository-secrets.test.ts test/dashboard-workspace.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement.** Also update the secrets card text, which now says the agent can read them.
- [ ] **Step 4:** Run `npm run lint && npm run typecheck && npm test && npm run build` — Expected: PASS.
- [ ] **Step 5:** Commit `feat: choose in the dashboard which secrets the factory keeps`.

## After the tasks (needs the owner)

Before the merge: sign Codex in for the factory, then repeat the throwaway test with it (its command goes through the proxy with the pass, its model traffic stays off it). Copilot cannot be tested while the account is refused by policy; it ships untested and the README says so.

1. Open the PR; merge when green; `scripts/deploy.sh`; confirm the worker and gateway stay up.
2. Switch `CLOUDFLARE_API_TOKEN` on sidequest-app to "kept by the factory" (the value has to be typed in again).
3. Run a staging deploy job. Expected: it succeeds, the job's value is the stand-in, and the job's calls list `api.cloudflare.com`. This is the first test with a real token.
