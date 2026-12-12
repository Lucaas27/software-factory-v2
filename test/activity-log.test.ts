import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { activityLog } from "../src/server/activity-log.ts";
import { AuditStore } from "../src/storage/audit.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";

test("new job changes, notes, deliveries and audit entries are logged once, history is not", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-activity-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const repositories = new RepositoryStore(path);
  const audit = new AuditStore(path);
  const db = new DatabaseSync(path);

  try {
    const repository = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
    const input = { repositoryId: repository.id, description: "", provider: "claude" as const, workerId: null };
    jobs.create({ ...input, title: "Old job" });
    const lines: string[] = [];
    const activity = activityLog(path, (line) => lines.push(line));
    const { job } = jobs.create({ ...input, title: "New job" });
    const short = job.id.slice(0, 8);
    db.prepare("INSERT INTO job_notes (job_id, generation, source, text, created_at) VALUES (?, 1, 'agent', ?, 1)").run(
      job.id,
      "Reading the code.\nThen editing.",
    );
    db.prepare(
      "INSERT INTO job_events (job_id, sequence, type, data, created_at) VALUES (?, 2, 'state_changed', ?, 'x')",
    ).run(job.id, JSON.stringify({ from: "queued", to: "claimed" }));
    db.prepare(
      "INSERT INTO job_deliveries (job_id, generation, status, branch, detail, created_at) VALUES (?, 1, 'failed', 'b', ?, 1)",
    ).run(job.id, "The provider request failed.");
    audit.record({ action: "goal.approved", summary: "Approved the plan" });
    activity.poll();

    expect(lines).toContain(`[job ${short}] created "New job"`);
    expect(lines).toContain(`[job ${short}] queued -> claimed "New job"`);
    expect(lines).toContain(`[job ${short}] agent: Reading the code. Then editing.`);
    expect(lines).toContain(`[job ${short}] delivery failed: The provider request failed.`);
    expect(lines).toContain("[you] goal.approved: Approved the plan");
    expect(lines.join("\n")).not.toContain("Old job");

    const count = lines.length;
    activity.poll();
    expect(lines).toHaveLength(count);
    activity.close();
  } finally {
    db.close();
    jobs.close();
    repositories.close();
    audit.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
