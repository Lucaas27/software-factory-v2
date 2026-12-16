import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoalStore } from "../src/storage/goals.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { LeadStore } from "../src/storage/lead.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";

const cleanups: (() => void)[] = [];

/** Closes and removes everything the tests opened. */
export function cleanLead(): void {
  for (const clean of cleanups.splice(0).reverse()) {
    clean();
  }
}

/** A factory with one GitHub repository that merges by itself, and the lead on for it. */
export function openLead(options: { on?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-lead-"));
  const path = join(dir, "factory.sqlite");
  const clock = { now: Date.parse("2026-12-16T12:00:00Z") };
  const repositories = new RepositoryStore(path);
  const settings = new SettingsStore(path);
  const jobs = new JobStore(path);
  const goals = new GoalStore(path);
  const lead = new LeadStore(path, { now: () => clock.now });
  settings.update({
    version: settings.get().version,
    maxConcurrent: 2,
    enabledProviders: ["claude"],
    deliveryMode: "auto_merge",
  });
  const repository = repositories.create({ provider: "github", owner: "acme", name: "shop", defaultBranch: "main" });

  if (options.on !== false) {
    lead.setRepository(repository.id, { enabled: true });
  }

  cleanups.push(() => {
    for (const store of [repositories, settings, jobs, goals, lead]) {
      store.close();
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const job = (title = "Add a basket") =>
    jobs.create({
      repositoryId: repository.id,
      title,
      description: "Shoppers can keep things.",
      provider: "claude",
      workerId: null,
      changeType: "feat",
    }).job;

  return { path, clock, repositories, settings, jobs, goals, lead, repository, job };
}
