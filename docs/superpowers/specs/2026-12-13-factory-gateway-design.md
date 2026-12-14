# Factory gateway: MCP servers and protected secrets

Status: stages 1 to 3 are released. Stage 4 is built on feat/protected-secrets (2026-12-14), not yet released.

## Intent

The owner wants to connect the factory to any MCP server, and to add more services over time, without giving
agents the real credentials. The same should apply to secrets saved in the dashboard.

## Goals

- Connect an MCP server once in the dashboard; choose which repositories and tools may use it.
- Jobs reach it through the factory. The agent never holds the server's sign-in.
- A dashboard secret marked as protected never reaches the agent; command-line tools still work with it.
- Every use is logged.

## Non-goals (first version)

- Moving to Postgres. One server and under 1 MB of data: SQLite stays.
- MCP servers that run as local programs (stdio). Their keys would have to be handed to the agent.
- Asking for approval before a risky call. The gateway makes it possible to add later.
- The model sign-ins entered in Settings (Claude, Codex, Copilot). They stay as they are.
- MCP for planner jobs.

## What the factory cannot protect

- Values that are not sent as they are over HTTP: database passwords, signing keys, request signing (for example AWS).
  These stay given to the agent, and the dashboard says so. A service reached through MCP needs no database password,
  so it can be removed from the dashboard then; it is still needed by a tool that connects to the database itself.
- Misuse during a job. An agent can use what it was given access to; it cannot take the credential away.
- Instructions hidden in a server's answers. Tool limits reduce the damage but do not remove it.
- Services that only accept sign-in from apps they have approved may not connect.

## Approaches

Who holds the MCP sign-in:

1. A gateway inside the factory. **Chosen by the owner.** Most work; agents never see tokens.
2. Tokens handed to the agent. Quick, but any job could copy them, and jobs share one user.
3. A hosted gateway. A third party holds the sign-ins; unattended use was not verified.

How protected secrets work (the designer's call, please check):

1. A forwarding proxy that swaps a stand-in for the real value. **Recommended.** Works with any tool that honours
   the usual proxy settings, without knowing each service.
2. Point each tool at a gateway address. No certificate needed, but every tool needs its own setting and many have none.
3. Factory-run commands ("deploy the Worker") instead of keys. Safest, but each service needs code.

Whether to build protected secrets at all (decided 2026-12-14):

1. Keep giving the value to the agent, with a narrower token. Minutes of work; the agent still sees it.
2. The forwarding proxy in the gateway. **Chosen by the owner**, although only one saved secret needs it today.

## Parts

### A user for each running job (chosen by the owner)

Today every agent runs as one user, so a job can read another's environment, and with it the job pass. Each job slot
(as many as jobs can run at once) gets its own system user, home folder and checkouts.

- When a job ends, every process of its user is stopped and the agent tool's own settings are reset, so nothing is
  left for the next job in that slot.
- Package caches stay per user. Disk use is limited on the server, so caches have a size limit and are cleared past it.
- Sign-ins kept as files (Codex) must work from several users. Whether copies survive token refresh needs a test.
- Considered: one job at a time (less work, slower, leftovers remain) and accepting the risk.

Both gateways run in a service of their own, reachable only inside the Compose network and never through the public
tunnel. It is restarted only when its own code changes, so a dashboard update does not cut a running job. A job proves
who it is with a pass that is made when the job is claimed and stops working when the attempt ends.

Both features need sign-in turned on and agents running as their own user (the Compose production setup). Elsewhere
they are refused: without that, an agent could read the factory's key or change these settings itself.

### MCP gateway

- **Settings page "Connections":** name, server address, sign-in (browser sign-in (OAuth), a pasted token, or none).
  Tokens are sealed with the factory's key, like other stored tokens, and refreshed by the factory.
- **Per repository:** which connections are on and which tools. Nothing is on until the person saves the choice. The
  form suggests the tools the server marks read-only, which is the server's own claim.
- **One connection per project.** A sign-in often reaches a whole account. Where the server can be limited by its
  address (Supabase takes a project), add one connection per project.
- **In a job:** the agent's MCP configuration lists one address per connection plus the job pass. Claude gets
  `--mcp-config` with `--strict-mcp-config`; Codex and Copilot get their equivalents.
- **On each call:** check the pass, refuse tools that are not ticked (and leave them out of the tool list), drop any
  sign-in the agent sent, add the stored one, forward. Log job, connection, tool and result status, never arguments or
  answers. Only tools are passed on; other MCP features are refused.
- **Server addresses:** HTTPS only, no private or internal addresses, no following redirects.

### Protected secrets

- Each repository secret and job variable can be "given to the agent" (as today) or "kept by the factory", with the
  hosts it may be sent to. Known names suggest their host (`CLOUDFLARE_API_TOKEN`: `api.cloudflare.com`;
  `SUPABASE_ACCESS_TOKEN`: `api.supabase.com`). Existing secrets keep working unchanged until switched. A new secret
  with a known name is suggested as "kept by the factory", also on the screen where an agent asks for one.
- The job gets a stand-in with the same prefix, length and character set, because some tools check a token's shape.
- The agent tool and its commands are given the proxy address (model traffic is excluded) and the factory's certificate. The proxy opens encrypted traffic only
  for hosts that have a protected secret; everything else passes through untouched.
- The stand-in is swapped for the real value only for that secret's hosts, in request headers (including basic
  authentication). Swapping in request bodies is off unless ticked for that secret (needed, for example, to upload a
  provider key to a Worker). A stand-in sent anywhere else is just a useless string.
- Real values in responses are replaced with the stand-in. With body swapping ticked, an agent that sets out to can
  still recover the value (store it at the service, then read it back changed), and the dashboard says so.
- The proxy serves only requests carrying a job pass, and refuses the machine itself, private addresses and other
  services of the factory.
- The certificate's private key stays in the factory's data folder, out of the agents' reach.
- The worker no longer receives protected values at all. Masking in notes and reports stays.

### If a gateway is unavailable

Calls fail with a clear message; nothing falls back to handing out the real value. A dashboard restart during a job
interrupts calls for a few seconds.

## Order of work

0. **Throwaway test first:** prove `wrangler`, the Supabase CLI and the three agent tools work through the proxy with a
   stand-in. An agent tool that cannot goes without protected secrets; if `wrangler` or the Supabase CLI cannot,
   revisit approach 2. Stages 1 and 2 do not wait for this.
1. A user for each running job.
2. MCP gateway with a pasted token, one server (Supabase), Claude, read-only tools, logging.
3. Browser sign-in (OAuth), any server address, Codex and Copilot, per-tool choice.
4. Protected secrets.

Each stage ships on its own.

## Throwaway test results (2026-12-14)

Through a proxy that asked for a pass and swapped a made-up stand-in for a made-up value, against the real APIs:

- `wrangler` 4.171.1 (`whoami`, and `deploy` as far as sign-in allows) and the Supabase CLI, in the factory image:
  pass sent, stand-in swapped. A full deploy with a real token is still to be done.
- Claude Code 2.1.345: its command went through the proxy and was swapped; its model traffic stayed off the proxy.
  Its telemetry (datadoghq.com) went through the proxy untouched.
- Codex: not tested, not signed in. Copilot: not tested, the account is refused by policy with or without a proxy.
- Tools needed the certificate through `NODE_EXTRA_CA_CERTS` (wrangler), `SSL_CERT_FILE` (Supabase CLI, a bundle
  with the system's certificates) and `CURL_CA_BUNDLE` (curl).

Decided by the owner on 2026-12-14: Codex and Copilot jobs get protected secrets too, though neither is tested yet.

Codex, tested later on 2026-12-14 with the built proxy, launched by the factory's runner outside its container: its
command was swapped, its model traffic stayed off the proxy, and its downloads from `oaiusercontent.com` passed
through untouched.

## How we know it works

- Two jobs running at once cannot read each other's environment or files.
- A job lists and calls a ticked tool; an unticked one is refused.
- The real token appears nowhere in the job's environment, files, notes or logs.
- A job whose attempt has ended is refused.
- With `CLOUDFLARE_API_TOKEN` kept by the factory, a staging deploy succeeds and the agent's value is the stand-in.
- The stand-in sent to another host arrives unchanged.

## Left to the builder

Database tables, how the pass is made, proxy library or hand-written, dashboard layout, log retention.
