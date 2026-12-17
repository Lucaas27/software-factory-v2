import { afterEach, expect, test } from "vitest";
import type { StopMatch } from "../src/lead/stops.ts";
import { openDatabase } from "../src/storage/database.ts";
import { LeadUnavailableError } from "../src/storage/lead.ts";
import { migration } from "../src/storage/migrations/059-lead-agent.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

afterEach(cleanLead);

const material = { title: "Add a basket", small: false, sections: [{ heading: "Ticket", text: "Add a basket" }] };
const match: StopMatch = { stop: "data_deletion", path: "db/migrations/1.sql", line: "DROP TABLE a;" };

test("a subject has one open run at a time", () => {
  const { lead, job } = openLead();
  const first = job();
  const run = { subject: { jobId: first.id }, kind: "review" as const, version: 1, material };
  const id = lead.queueRun(run);
  expect(id).toEqual(expect.any(String));
  expect(lead.queueRun(run)).toBeNull();
  expect(lead.queueRun({ ...run, subject: { jobId: job("Other").id } })).toEqual(expect.any(String));
});

test("a day has a limit, and the next day starts again", () => {
  const { lead, job, clock } = openLead();
  lead.setSettings({ runsPerDay: 2 });
  const run = () => lead.queueRun({ subject: { jobId: job().id }, kind: "review", version: 1, material });
  expect(run()).not.toBeNull();
  expect(run()).not.toBeNull();
  expect(run()).toBeNull();
  expect(lead.runsLeftToday()).toBe(0);
  clock.now += 24 * 60 * 60_000;
  expect(run()).not.toBeNull();
});

test("the day's limit is 120 unless it is changed", () => {
  expect(openLead().lead.settings()).toEqual({ paused: false, runsPerDay: 120 });
});

test("nothing is queued while paused, or where the lead is off", () => {
  const { lead, job, repository } = openLead();
  const run = { subject: { jobId: job().id }, kind: "review" as const, version: 1, material };
  lead.setSettings({ paused: true });
  expect(lead.queueRun(run)).toBeNull();
  lead.setSettings({ paused: false });
  lead.setRepository(repository.id, { enabled: false });
  expect(lead.queueRun(run)).toBeNull();
});

test("only a GitHub repository that merges by itself can have a lead", () => {
  const { lead, repositories, repository } = openLead({ on: false });
  repositories.setDeliveryMode(repository.id, "open_pr");
  expect(() => lead.setRepository(repository.id, { enabled: true })).toThrow(LeadUnavailableError);
  const other = repositories.create({ provider: "bitbucket", owner: "acme", name: "shop", defaultBranch: "main" });
  expect(() => lead.setRepository(other.id, { enabled: true })).toThrow(LeadUnavailableError);
});

test("changing how work is merged switches the lead off, and back does not switch it on", () => {
  const { lead, repositories, repository, settings } = openLead();
  expect(lead.repository(repository.id).enabled).toBe(true);
  repositories.setDeliveryMode(repository.id, "manual");
  repositories.setDeliveryMode(repository.id, null);
  expect(lead.repository(repository.id).enabled).toBe(false);

  lead.setRepository(repository.id, { enabled: true });
  const { version, maxConcurrent, enabledProviders } = settings.get();
  settings.update({ version, maxConcurrent, enabledProviders, deliveryMode: "open_pr" });
  expect(lead.repository(repository.id).enabled).toBe(false);
});

test("a run uses the agent chosen for the lead, else the one a job would get", () => {
  const { lead, job, jobs, repository } = openLead();
  const agentOf = () => {
    const id = lead.queueRun({ subject: { jobId: job().id }, kind: "review", version: 1, material })!;
    const { provider, model, effort } = jobs.get(lead.run(id)!.jobId)!;
    return { provider, model, effort };
  };
  expect(agentOf().provider).toBe("claude");
  lead.setRepository(repository.id, { enabled: true, agent: { provider: "codex", effort: "high" } });
  expect(agentOf()).toMatchObject({ provider: "codex", effort: "high" });
});

test("allowing clears what was shown; a reply in words does not", () => {
  const { lead, job } = openLead();
  const subject = { jobId: job().id };
  const ask = () =>
    lead.ask({
      subject,
      kind: "review",
      stops: ["data_deletion"],
      matches: [match],
      question: "Drop it?",
      reason: "It is unused",
    });

  lead.reply(ask(), "Yes, that is fine, go on");
  expect(lead.allowedFor(subject)).toEqual({ stops: [], matches: [] });
  expect(lead.items()).toEqual([]);

  lead.allow(ask());
  expect(lead.allowedFor(subject)).toEqual({ stops: ["data_deletion"], matches: [match] });
});

test("only an item raised by a stop can be allowed, and only once", () => {
  const { lead, job } = openLead();
  const subject = { jobId: job().id };
  const plain = lead.ask({ subject, kind: "review", question: "Which colour?", reason: "Not in the ticket" });
  expect(() => lead.allow(plain)).toThrow();
  lead.reply(plain, "Blue");
  expect(() => lead.reply(plain, "Red")).toThrow();
});

test("a subject has one open item", () => {
  const { lead, job } = openLead();
  const subject = { jobId: job().id };
  const ask = (question: string) => lead.ask({ subject, kind: "review", question, reason: "r" });
  expect(ask("One?")).toBe(ask("Two?"));
  expect(lead.items().map((item) => item.question)).toEqual(["One?"]);
});

test("a reset sets the counts back to zero", () => {
  const { lead, job, clock } = openLead();
  const subject = { jobId: job().id };
  for (let round = 0; round < 2; round += 1) {
    const id = lead.queueRun({ subject, kind: "review", version: 1, material })!;
    lead.settleRun(id, "applied", "send_back");
    clock.now += 1_000;
  }
  expect(lead.counts(subject)).toMatchObject({ sendBacks: 2, planChanges: 0, retries: 0 });
  lead.resetCounts(subject);
  expect(lead.counts(subject).sendBacks).toBe(0);
});

test("the migration can run twice", () => {
  const { path } = openLead();
  const db = openDatabase(path);
  expect(() => migration.up(db)).not.toThrow();
  db.close();
});

test("switching the lead on takes back merges that wait for checks, so they are reviewed first", () => {
  const f = openLead({ on: false });
  const waiting = f.job().id;
  f.delivered(waiting);
  const approved = f.job("By hand").id;
  f.delivered(approved);
  f.db.prepare("UPDATE job_deliveries SET merge_until = ? WHERE job_id = ?").run(f.clock.now + 60_000, waiting);
  f.db
    .prepare("UPDATE job_deliveries SET merge_until = ?, approved = 1 WHERE job_id = ?")
    .run(f.clock.now + 60_000, approved);
  f.lead.setRepository(f.repository.id, { enabled: true });
  const merging = f.db.prepare("SELECT job_id FROM job_deliveries WHERE merge_until IS NOT NULL").all();
  expect(merging).toEqual([{ job_id: approved }]);
  expect(f.lead.work().needs).toMatchObject([{ kind: "review", subject: { jobId: waiting } }]);
});
