import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { TokenStore } from "../src/storage/tokens.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

function setup(signedIn: boolean) {
  const path = join(mkdtempSync(join(tmpdir(), "factory-agents-")), "factory.sqlite");
  const calls: string[] = [];
  const tokens = new TokenStore(path, { secretKey: Buffer.alloc(32, 1), environment: {} });
  const pending = { url: "https://github.com/login/device", code: "1A2B-3C4D", expiresAt: 99 };
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs: new JobStore(path),
    repositories: new RepositoryStore(path),
    workers: new WorkerCredentialStore(path),
    settings: new SettingsStore(path),
    tokens,
    isIdempotencyConflict: () => false,
    agents: {
      status: async (provider) => ({
        installed: true,
        signedIn: signedIn && provider === "codex",
        pending: null,
        error: null,
      }),
      start: async (provider) => {
        calls.push(`start ${provider}`);
        return pending;
      },
      cancel: async (provider) => {
        calls.push(`cancel ${provider}`);
      },
      signOut: async (provider) => {
        calls.push(`sign-out ${provider}`);
      },
    },
  });
  const request = (method: string) => new Request("https://f.example/api/v1/agents", { method });

  return { admin, tokens, calls, pending, request };
}

test("each agent says whether it can run jobs, and how it is signed in", async () => {
  const { admin, tokens, request } = setup(true);
  tokens.set("copilot_token", "github_pat_abcdefgh");

  const body = (await (await admin("listAgents", request("GET"))).json()) as { agents: Record<string, unknown>[] };

  expect(body.agents).toEqual([
    expect.objectContaining({ provider: "claude", ready: false, method: null }),
    expect.objectContaining({ provider: "codex", ready: true, method: "sign-in" }),
    expect.objectContaining({ provider: "copilot", ready: true, method: "token" }),
  ]);
  expect(JSON.stringify(body)).not.toContain("github_pat_abcdefgh");
});

test("signing in, cancelling and signing out", async () => {
  const { admin, calls, pending, request } = setup(false);
  const params = { id: "copilot" };

  const started = await admin("signInAgent", request("POST"), params);
  expect(await started.json()).toEqual({ pending });
  expect((await admin("cancelAgentSignIn", request("DELETE"), params)).status).toBe(200);
  expect((await admin("signOutAgent", request("POST"), params)).status).toBe(200);
  expect(calls).toEqual(["start copilot", "cancel copilot", "sign-out copilot"]);
  // Claude is connected with a token, not here.
  expect((await admin("signInAgent", request("POST"), { id: "claude" })).status).toBe(400);
});
