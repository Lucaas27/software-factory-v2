import { afterEach, expect, test } from "vitest";
import { cleanLead, openLead } from "./lead-fixture.ts";

afterEach(cleanLead);

const none = { needs: [], steps: [], questions: [] };
const material = { title: "t", small: false, sections: [] };

test("a finished job with a pull request needs a review of that commit", () => {
  const { lead, job, delivered } = openLead();
  const { id } = job();
  const generation = delivered(id, { headSha: "b".repeat(40) });
  expect(lead.work()).toEqual({
    ...none,
    needs: [
      {
        kind: "review",
        subject: { jobId: id },
        version: 1,
        generation,
        headSha: "b".repeat(40),
        pull: { owner: "acme", name: "shop", number: 7 },
      },
    ],
  });
});

test("a finished job that changed nothing is reviewed without a pull request", () => {
  const { lead, job, delivered } = openLead();
  delivered(job().id, { status: "no_changes", number: null });
  expect(lead.work().needs).toMatchObject([{ kind: "review", pull: null }]);
});

test("a written plan, an open question and a failed job each need a decision", () => {
  const { lead, job, planned, asking, attempt } = openLead();
  const goal = planned();
  const question = job("Question").id;
  asking(question, "Which colour?");
  const failed = job("Failed").id;
  attempt(failed, "failed");
  const interrupted = job("Interrupted").id;
  attempt(interrupted, "interrupted");
  const { needs, questions, steps } = lead.work();
  expect(needs.map(({ kind, subject }) => [kind, subject])).toEqual(
    expect.arrayContaining([
      ["plan", { goalId: goal.id }],
      ["question", { jobId: question }],
      ["failure", { jobId: failed }],
      ["failure", { jobId: interrupted }],
    ]),
  );
  expect(needs).toHaveLength(4);
  expect([...questions, ...steps]).toEqual([]);
});

test("a failed planner is a failure of its goal", () => {
  const { lead, goal, attempt } = openLead();
  const { id, plannerJobId } = goal();
  attempt(plannerJobId!, "failed");
  expect(lead.work().needs).toMatchObject([{ kind: "failure", subject: { goalId: id } }]);
});

test("jobs a person holds, stopped or put away are left alone", () => {
  const { lead, job, delivered, attempt, jobs, db } = openLead();
  attempt(job("Stopped").id, "stopped");
  const archived = job("Archived").id;
  attempt(archived, "failed");
  jobs.setArchived(archived, true);
  const held = job("Held").id;
  attempt(held, "failed");
  db.prepare("UPDATE jobs SET held = 1 WHERE id = ?").run(held);
  const reviewed = job("Archived in review").id;
  delivered(reviewed);
  db.prepare("UPDATE jobs SET archived = 1 WHERE id = ?").run(reviewed);
  job("Queued");
  expect(lead.work()).toEqual(none);
});

test("nothing is found where the lead is off or everything is paused", () => {
  const { lead, job, delivered, repository } = openLead();
  delivered(job().id);
  lead.setSettings({ paused: true });
  expect(lead.work()).toEqual(none);
  lead.setSettings({ paused: false });
  lead.setRepository(repository.id, { enabled: false });
  expect(lead.work()).toEqual(none);
});

test("a subject with an open run or question is not found again, and a lead run is not work itself", () => {
  const { lead, job, delivered, attempt, db } = openLead();
  const running = job("Running").id;
  delivered(running);
  lead.queueRun({ subject: { jobId: running }, kind: "review", version: 1, material });
  const asked = job("Asked").id;
  delivered(asked);
  lead.ask({ subject: { jobId: asked }, kind: "review", question: "May I?", reason: "r" });
  const own = db.prepare("SELECT job_id FROM lead_runs").get() as { job_id: string };
  attempt(own.job_id, "failed");
  expect(lead.work()).toEqual(none);
});

test("a job that is already being merged is left alone", () => {
  const { lead, job, delivered, jobs } = openLead();
  const { id } = job();
  delivered(id);
  jobs.approveMerge(id, 1);
  expect(lead.work()).toEqual(none);
});

test("a conflict is fixed without an agent deciding, three times at most", () => {
  const { lead, job, delivered, jobs, db } = openLead();
  const { id } = job();
  delivered(id, { conflicting: 1 });

  for (let round = 0; round < 3; round += 1) {
    expect(lead.work()).toEqual({
      ...none,
      steps: [{ step: "fix_conflict", jobId: id, version: jobs.get(id)!.version }],
    });
    jobs.fixConflicts(id, jobs.get(id)!.version, { step: true });
    db.prepare("DELETE FROM job_deliveries").run();
    delivered(id, { conflicting: 1 });
  }

  expect(lead.work()).toMatchObject({ steps: [], questions: [{ subject: { jobId: id }, kind: "review" }] });
});

test("a failed delivery is sent once more, then the owner is asked", () => {
  const { lead, job, delivered, jobs } = openLead();
  const { id } = job();
  delivered(id, { status: "failed", number: null });
  expect(lead.work()).toEqual({ ...none, steps: [{ step: "redeliver", jobId: id, version: 1 }] });
  jobs.redeliver(id, 1, { step: true });
  delivered(id, { status: "failed", number: null });
  expect(lead.work()).toMatchObject({ needs: [], steps: [], questions: [{ subject: { jobId: id } }] });
});

test("work merged by hand is finished, and a pull request closed by hand is asked about", () => {
  const { lead, job, delivered } = openLead();
  const merged = job("Merged").id;
  delivered(merged, { status: "merged" });
  const closed = job("Closed").id;
  delivered(closed, { closed: 1 });
  expect(lead.work()).toMatchObject({
    needs: [],
    steps: [{ step: "finish", jobId: merged }],
    questions: [{ subject: { jobId: closed }, kind: "review" }],
  });
});

test("a plan the owner wrote about waits for the owner until it is handed over", () => {
  const { lead, planned, goals, writePlan } = openLead();
  const { id } = planned();
  goals.say(id, "Please add a search box.");
  writePlan(id, { summary: "Two jobs.", jobs: [{ title: "Basket" }, { title: "Search" }] });
  expect(lead.work()).toMatchObject({ needs: [], questions: [{ subject: { goalId: id }, kind: "plan" }] });
  lead.handOver(id);
  expect(lead.work()).toMatchObject({ needs: [{ kind: "plan", subject: { goalId: id } }], questions: [] });
  goals.say(id, "One more thing.");
  writePlan(id, { summary: "Two jobs.", jobs: [{ title: "Basket" }, { title: "Search" }] });
  expect(lead.work().questions).toHaveLength(1);
});

test("a goal still being talked through, approved or cancelled needs no decision on its plan", () => {
  const { lead, planned, goals, db } = openLead();
  const talking = planned(undefined, "Talking").id;
  db.prepare("UPDATE goals SET discussing = 1 WHERE id = ?").run(talking);
  goals.cancel(planned(undefined, "Cancelled").id);
  const approved = planned(undefined, "Approved").id;
  goals.approve(approved, goals.latestPlan(approved)!.plan);
  expect(lead.work()).toEqual(none);
});

test("a goal that creates a repository always waits for the owner", () => {
  const { lead, planned, db } = openLead();
  db.prepare("UPDATE goals SET new_project = 1 WHERE id = ?").run(planned().id);
  expect(lead.work()).toMatchObject({ needs: [], questions: [{ kind: "plan" }] });
});

test("an agent that asks for a secret gets it from the owner only", () => {
  const { lead, job, asking } = openLead();
  asking(job().id, "I need the key.", ["SHOP_KEY"]);
  expect(lead.work()).toMatchObject({ needs: [], questions: [{ kind: "question", question: "I need the key." }] });
});

test("a question the owner has not answered for 30 minutes frees its place", () => {
  const { lead, job, asking, clock } = openLead();
  const { id } = job();
  asking(id, "Which colour?");
  lead.ask({ subject: { jobId: id }, kind: "question", question: "Which colour?", reason: "r" });
  clock.now += 30 * 60_000 - 1;
  expect(lead.work()).toEqual(none);
  clock.now += 1;
  expect(lead.work()).toEqual({ ...none, steps: [{ step: "park_question", jobId: id, version: 1 }] });
});

test("an item closes when the owner acts on the job or plan itself", () => {
  const { lead, job, delivered, jobs, planned, goals, asking } = openLead();
  const ready = job().id;
  delivered(ready);
  lead.ask({ subject: { jobId: ready }, kind: "review", question: "q", reason: "r" });
  const goal = planned().id;
  lead.ask({ subject: { goalId: goal }, kind: "plan", question: "q", reason: "r" });
  const asked = job().id;
  asking(asked, "Which colour?");
  lead.ask({ subject: { jobId: asked }, kind: "question", question: "q", reason: "r" });
  lead.closeSettled();
  expect(lead.items()).toHaveLength(3);
  jobs.sendBack(ready, 1, "Make it blue");
  goals.approve(goal, goals.latestPlan(goal)!.plan);
  jobs.answer(asked, "Blue");
  lead.closeSettled();
  expect(lead.items()).toEqual([]);
});

test("the owner sending work back starts the lead's counts again", () => {
  const { lead, job, delivered, jobs } = openLead();
  const { id } = job();
  delivered(id);
  const run = lead.queueRun({ subject: { jobId: id }, kind: "review", version: 1, material })!;
  jobs.sendBack(id, 1, "Not yet", { by: "lead" });
  lead.settleRun(run, "applied", "send_back");
  expect(lead.counts({ jobId: id }).sendBacks).toBe(1);
  delivered(id);
  jobs.sendBack(id, jobs.get(id)!.version, "Make it blue");
  expect(lead.counts({ jobId: id }).sendBacks).toBe(0);
});
