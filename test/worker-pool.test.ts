import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { SettingsStore } from "../src/storage/settings.ts";
import { TokenStore } from "../src/storage/tokens.ts";
import { runLocalWorker } from "../src/workers/local.ts";

test("the built-in worker asks for as many jobs at once as Settings allows, and grows when it is raised", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-pool-"));
  const databasePath = join(root, "factory.sqlite");
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "claude"), 0o755);
  // Claim requests are never answered, so each one still open belongs to a different lane.
  let waiting = 0;
  let leads = 0;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }
    const lead = (JSON.parse(body) as { lane?: string }).lane === "lead" ? 1 : 0;
    waiting += 1 - lead;
    leads += lead;
    response.on("close", () => {
      waiting -= 1 - lead;
      leads -= lead;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // The agent counts as signed in because a token is saved for it in Settings.
  const secretKey = randomBytes(32);
  const tokens = new TokenStore(databasePath, { secretKey });
  tokens.set("claude_oauth", "synthetic-claude-token-for-test");
  tokens.close();
  const settings = new SettingsStore(databasePath);
  const setLimit = (maxConcurrent: number) =>
    settings.update({ version: settings.get().version, maxConcurrent, enabledProviders: ["claude"] });
  setLimit(3);
  const controller = new AbortController();

  try {
    const running = runLocalWorker({
      dataDir: join(root, "data"),
      databasePath,
      apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      signal: controller.signal,
      log: () => {},
      environment: { PATH: bin, FACTORY_SECRET_KEY: secretKey.toString("base64url") } as unknown as NodeJS.ProcessEnv,
      recheckMs: 20,
    });
    await vi.waitFor(() => expect(waiting).toBe(3), { timeout: 5_000 });
    setLimit(5);
    await vi.waitFor(() => expect(waiting).toBe(5), { timeout: 5_000 });
    // One more place, whatever the setting says, that only asks for the lead agent's runs.
    await vi.waitFor(() => expect(leads).toBe(1), { timeout: 5_000 });
    controller.abort();
    await expect(running).resolves.toBeUndefined();
  } finally {
    controller.abort();
    settings.close();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
