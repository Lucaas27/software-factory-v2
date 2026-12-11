import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

test("the audit timeline joins job changes, deliveries and dashboard actions, newest first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-audit-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path);
  const workers = new WorkerCredentialStore(path);
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const audit = new AuditStore(path);
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    jobs,
    repositories,
    workers,
    settings,
    audit,
    isIdempotencyConflict: () => false,
  });
  const call = (action: Parameters<typeof admin>[0], method: string, url: string, body?: object, params = {}) =>
    admin(
      action,
      new Request(`https://f.example${url}`, {
        method,
        ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      }),
      params,
    );
  const repoParams = { provider: "github", owner: "acme", name: "app" };

  try {
    await call("putRepository", "PUT", "/api/v1/repositories/github/acme/app", { defaultBranch: "main" }, repoParams);
    await call(
      "putRepository",
      "PUT",
      "/api/v1/repositories/github/acme/app",
      {
        defaultBranch: "main",
        deliveryMode: "open_pr",
        checks: ["npm test"],
      },
      repoParams,
    );
    // Saving the same values again adds nothing.
    await call(
      "putRepository",
      "PUT",
      "/api/v1/repositories/github/acme/app",
      {
        defaultBranch: "main",
        deliveryMode: "open_pr",
        checks: ["npm test"],
      },
      repoParams,
    );
    const repository = repositories.find({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" })!;
    const current = settings.get();
    await call("updateSettings", "PUT", "/api/v1/settings", {
      version: current.version,
      maxConcurrent: 3,
      enabledProviders: current.enabledProviders,
    });

    const { credential } = workers.redeemEnrollment(
      workers.issueEnrollment({ name: "w", providers: ["claude"] }).token,
    );
    const { job } = jobs.create({
      repositoryId: repository.id,
      title: "Add login",
      description: "",
      provider: "claude",
      workerId: null,
      changeType: "feat",
    });
    const lease = claims.claimForCredential(credential, randomUUID(), ["claude"])!;
    const ref = { attemptId: lease.attemptId, generation: lease.generation };
    claims.reportForCredential(credential, ref, "working");
    claims.reportForCredential(credential, ref, "verifying");
    claims.reportForCredential(credential, ref, "ready", {
      status: "pull_request_open",
      branch: "feat/x",
      headSha: null,
      pullRequestUrl: "https://github.com/acme/app/pull/7",
      pullRequestNumber: 7,
      detail: "Pull request opened.",
    });
    jobs.transitionManually(job.id, jobs.get(job.id)!.version, "done");

    const response = await call("listAudit", "GET", "/api/v1/audit?limit=50");
    expect(response.status).toBe(200);
    const { entries } = (await response.json()) as {
      entries: { at: number; actor: string; action: string; summary: string }[];
    };
    const actions = entries.map((entry) => entry.action);

    expect(actions[0]).toBe("job.approved");
    expect(entries[0]).toMatchObject({ actor: "you", summary: "Approved: Add login" });
    expect(actions).toContain("delivery.pull_request_open");
    expect(entries.find((entry) => entry.action === "delivery.pull_request_open")?.summary).toBe(
      "Opened a pull request #7: Add login",
    );
    expect(entries.find((entry) => entry.action === "job.claimed")?.actor).toBe("worker");
    expect(actions.filter((action) => action === "repository.checks")).toHaveLength(1);
    expect(actions).toEqual(
      expect.arrayContaining([
        "job.created",
        "settings.changed",
        "repository.added",
        "repository.delivery",
        "repository.checks",
      ]),
    );
    expect(entries.find((entry) => entry.action === "settings.changed")?.summary).toBe(
      `Changed settings: jobs at once ${current.maxConcurrent} → 3`,
    );

    const scoped = audit.timeline({ repositoryId: randomUUID() });
    expect(scoped.map((entry) => entry.action)).toEqual(["settings.changed"]);
    const older = audit.timeline({ before: entries.at(-1)!.at });
    expect(older.every((entry) => entry.at < entries.at(-1)!.at)).toBe(true);
    expect((await call("listAudit", "GET", "/api/v1/audit?before=abc")).status).toBe(400);
  } finally {
    audit.close();
    settings.close();
    repositories.close();
    workers.close();
    claims.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
