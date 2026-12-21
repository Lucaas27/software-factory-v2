import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { TokenStore } from "../src/storage/tokens.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

function withApi(
  copy:
    | ((saved?: string) => Promise<{
        copied: string[];
        failed: { repository: string; reason: string }[];
        signing?: { started: string[]; failed: { repository: string; reason: string }[] };
      }>)
    | undefined,
  run: (api: {
    save(name: string, value: string): Promise<Response>;
    tokens: TokenStore;
    audit: string[];
  }) => Promise<void>,
) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-copy-"));
    const path = join(dir, "factory.sqlite");
    const jobs = new JobStore(path);
    const repositories = new RepositoryStore(path);
    const workers = new WorkerCredentialStore(path);
    const settings = new SettingsStore(path);
    const tokens = new TokenStore(path, { secretKey: Buffer.alloc(32, 7) });
    const audit: string[] = [];
    const handle = createAdminApi({
      auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
      jobs,
      repositories,
      workers,
      settings,
      tokens,
      audit: {
        record: (entry) => void audit.push(`${entry.action}: ${entry.summary}`),
        timeline: () => [],
        page: (() => []) as never,
      },
      ...(copy ? { copySharedSecrets: copy } : {}),
      isIdempotencyConflict: () => false,
    });

    try {
      await run({
        tokens,
        audit,
        save: (name, value) =>
          handle(
            "setToken",
            new Request(`https://f.example/api/v1/settings/tokens/${name}`, {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ value }),
            }),
            { name },
          ),
      });
    } finally {
      for (const store of [tokens, settings, workers, repositories, jobs]) store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test(
  "saving a shared secret copies to the app repositories once the save is stored",
  withApi(
    async () => ({ copied: ["acme/streaks"], failed: [] }),
    async ({ save, tokens, audit }) => {
      const response = await save("expo", "expo-secret-value-1");

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ token: { name: "expo" } });
      expect(tokens.read("expo")).toBe("expo-secret-value-1");
      expect(audit.join("\n")).toContain("app.secrets_copied");
    },
  ),
);

test(
  "a failed copy is reported without values and does not undo the save",
  withApi(
    async () => ({ copied: [], failed: [{ repository: "acme/streaks", reason: "GitHub could not be reached." }] }),
    async ({ save, tokens, audit }) => {
      const response = await save("cloudflare", "cloudflare-secret-value-1");
      const text = await response.text();

      expect(response.status).toBe(200);
      expect(JSON.parse(text).copyFailed).toEqual([
        { repository: "acme/streaks", reason: "GitHub could not be reached." },
      ]);
      expect(text).not.toContain("secret-value");
      expect(tokens.read("cloudflare")).toBe("cloudflare-secret-value-1");
      expect(audit.join("\n")).toContain("app.secrets_copy_failed");
      expect(audit.join("\n")).not.toContain("secret-value");
    },
  ),
);

test(
  "a copy that throws is still only a report",
  withApi(
    async () => {
      throw new Error("boom cloudflare-secret-value-1");
    },
    async ({ save, tokens }) => {
      const response = await save("cloudflare", "cloudflare-secret-value-1");
      const text = await response.text();

      expect(response.status).toBe(200);
      expect(JSON.parse(text).copyFailed).toHaveLength(1);
      expect(text).not.toContain("secret-value");
      expect(tokens.read("cloudflare")).toBe("cloudflare-secret-value-1");
    },
  ),
);

test("other tokens do not trigger a copy", async () => {
  let calls = 0;

  await withApi(
    async () => {
      calls += 1;
      return { copied: [], failed: [] };
    },
    async ({ save }) => {
      expect((await save("bitbucket_publish", "bitbucket-token-1234")).status).toBe(200);
    },
  )();

  expect(calls).toBe(0);
});

const asked: (string | undefined)[] = [];

test(
  "saving the App Store Connect key passes on which secret it was, and the signing it started is recorded",
  withApi(
    async (saved) => {
      asked.push(saved);
      return {
        copied: ["acme/streaks"],
        failed: [],
        signing: { started: ["acme/streaks"], failed: [{ repository: "acme/notes", reason: "GitHub said 404." }] },
      };
    },
    async ({ save, audit }) => {
      const response = await save("app_store_connect_key_id", "ABCDEFGHIJ");

      expect(response.status).toBe(200);
      expect(asked).toEqual(["app_store_connect_key_id"]);
      expect(audit.join("\n")).toContain("app.signing_started: Started setting up iOS signing in acme/streaks");
      expect(audit.join("\n")).toContain(
        "app.signing_start_failed: Could not start setting up iOS signing in acme/notes",
      );
    },
  ),
);
