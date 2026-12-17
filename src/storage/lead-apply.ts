import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  type LeadAction,
  type LeadDecision,
  leadDecision,
  leadLimits,
  stopsRaised,
  stopWords,
} from "../lead/decision.ts";
import { type StopMatch, unallowed } from "../lead/stops.ts";
import { inTransaction } from "./database.ts";
import { GoalStore } from "./goals.ts";
import { JobStore } from "./jobs.ts";
import { type LeadRun, LeadStore } from "./lead.ts";

// Carries out what the lead agent decided, or asks the owner instead. The lead only says what it wants; whether that
// happens is decided here, from facts the server read itself.

export type LeadFacts = {
  // The pull request's commit right now, or null where there is none.
  headSha: string | null;
  // What the fixed rules found in the change as it is right now.
  matches: StopMatch[];
  checks: "passed" | "failed" | "none";
  // The names of the checks that failed.
  failed: string[];
};

export type LeadOutcome = "applied" | "asked" | "dropped";

// What each action is called when the owner is asked about it instead.
const wanted: Record<LeadAction, string> = {
  merge: "merge this work",
  accept: "accept this work as it is",
  send_back: "send this work back",
  approve: "approve this plan",
  change: "ask the planner for changes",
  answer: "answer the agent",
  retry: "try this again",
  split: "split this job into smaller ones",
  ask_owner: "ask you",
};

/** Does what the run decided, in one transaction. Dropped when the job or plan is no longer as the lead saw it. */
export function applyDecision(db: DatabaseSync, runId: string, facts: LeadFacts, now: number): LeadOutcome {
  const lead = new LeadStore(db, { now: () => now });

  try {
    return inTransaction(db, () => {
      const run = lead.run(runId);

      if (run?.state !== "reported") {
        return "dropped";
      }

      if (!isCurrent(db, lead, run, facts)) {
        lead.settleRun(run.id, "dropped");
        return "dropped";
      }

      return carryOut(db, lead, run, leadDecision(run.kind).parse(run.decision), facts, now);
    });
  } catch (error) {
    // The job or plan was as expected, so trying again would end the same way. Nothing above was kept.
    return inTransaction(db, () => {
      const run = lead.run(runId)!;
      lead.ask({
        subject: run.subject,
        kind: run.kind,
        question: "The lead agent's decision could not be carried out. Please decide here.",
        reason: error instanceof Error && !(error instanceof z.ZodError) ? error.message : "It was not valid.",
      });
      lead.settleRun(run.id, "failed");
      return "asked";
    });
  }
}

/** Whether the job or plan is still exactly what the lead looked at, and the lead may still act on it. */
function isCurrent(db: DatabaseSync, lead: LeadStore, run: LeadRun, facts: LeadFacts): boolean {
  const row =
    "jobId" in run.subject
      ? db
          .prepare(`
          SELECT j.version, r.lead_enabled AS enabled, j.archived OR j.held AS away FROM jobs j
          JOIN repositories r ON r.id = j.repository_id WHERE j.id = ?
        `)
          .get(run.subject.jobId)
      : db
          .prepare(`
          SELECT p.version, r.lead_enabled AS enabled, g.archived OR g.state <> 'draft' AS away FROM goals g
          JOIN jobs p ON p.id = g.planner_job_id JOIN repositories r ON r.id = g.repository_id WHERE g.id = ?
        `)
          .get(run.subject.goalId);

  if (!row) {
    return false;
  }

  const subject = z.object({ version: z.number(), enabled: z.number(), away: z.number() }).parse(row);

  if (subject.version !== run.version || !subject.enabled || subject.away || lead.settings().paused) {
    return false;
  }

  if (run.headSha !== null && facts.headSha !== run.headSha) {
    return false;
  }

  return run.kind !== "question" || new JobStore(db).question(jobOf(run))?.answer === null;
}

function jobOf(run: LeadRun): string {
  if (!("jobId" in run.subject)) {
    throw new Error("This decision is about a goal, not a job");
  }

  return run.subject.jobId;
}

function carryOut(
  db: DatabaseSync,
  lead: LeadStore,
  run: LeadRun,
  decision: LeadDecision,
  facts: LeadFacts,
  now: number,
): LeadOutcome {
  const { subject, kind } = run;
  const allowed = lead.allowedFor(subject);
  const about = lead.aboutOf(subject, kind, run.headSha);
  const judgements = lead.judgements(subject, kind, about);
  // What was answered in words is still owed an Allow, whatever the lead says the second time.
  const owed = decision.action === "merge" || decision.action === "approve" ? judgements.owed : [];
  const raised = [...new Set([...stopsRaised(decision), ...owed])].filter((stop) => !judgements.allowed.includes(stop));
  // The rules look at what would ship, so they hold back a merge. Work that is sent back ships nothing.
  const matches = decision.action === "merge" ? unallowed(facts.matches, allowed.matches) : [];
  const stops = [...new Set([...raised, ...matches.map((match) => match.stop)])];
  const ask = (question: string, recommendation = decision.recommendation, unchecked?: string[]): LeadOutcome => {
    lead.ask({
      subject,
      kind,
      stops,
      matches,
      judged: raised,
      about,
      unchecked,
      question,
      recommendation,
      reason: decision.reason,
    });
    lead.settleRun(run.id, "applied", "ask_owner");
    return "asked";
  };
  const instead = (why: string) => ask(`The lead wanted to ${wanted[decision.action]}, but ${why}.`, decision.text);

  if (decision.action === "ask_owner") {
    return ask(decision.text!);
  }

  if (stops.length) {
    return instead(`this touches ${stops.map((stop) => stopWords[stop]).join(" and ")}`);
  }

  const jobs = new JobStore(db);
  const goals = new GoalStore(db);
  const counts = lead.counts(subject);
  const by = { by: "lead" as const };

  switch (decision.action) {
    case "merge":
      if (run.headSha === null) {
        return instead("there is no pull request to merge");
      }
      // The lead read the owner's answer about this very commit, and still wants to merge.
      if (facts.checks !== "passed" && !lead.answeredUnchecked(subject, run.headSha, facts.failed)) {
        const why = facts.checks === "failed" ? `a check failed (${facts.failed.join(", ")})` : "no checks ran on it";
        return ask(
          `The lead wanted to merge this work, but ${why}. Reply "merge it anyway" to merge this commit as it is.`,
          decision.text,
          facts.failed,
        );
      }
      jobs.approveMerge(jobOf(run), run.version, {
        ...by,
        ...(facts.checks === "passed" ? {} : { unchecked: facts.failed }),
      });
      break;
    case "accept":
      if (run.headSha !== null) {
        return instead("its pull request would stay open");
      }
      if (jobs.deliveries(jobOf(run))[0]?.status !== "no_changes") {
        return instead("its work has not reached the main branch");
      }
      jobs.transitionManually(jobOf(run), run.version, "done", by);
      break;
    case "send_back":
      if (counts.sendBacks >= leadLimits.sendBacks) {
        return instead(`it already did so ${leadLimits.sendBacks} times`);
      }
      jobs.sendBack(jobOf(run), run.version, decision.text!, by);
      break;
    case "approve":
      if (goals.get(goalOf(run))?.product) {
        return instead("a product brief is yours to approve");
      }
      approvePlan(goals, goalOf(run), now);
      break;
    case "change":
      if (counts.planChanges >= leadLimits.planChanges) {
        return instead(`it already did so ${leadLimits.planChanges} times`);
      }
      goals.say(goalOf(run), decision.text!, now, by);
      break;
    case "answer":
      jobs.answer(jobOf(run), decision.text!, by);
      break;
    case "retry":
      if (counts.retries >= leadLimits.retries) {
        return instead(`it already did so ${leadLimits.retries} times`);
      }
      if ("jobId" in subject) {
        const granted = lead.grantsAttempt(subject.jobId);
        if (jobs.attemptsLeft(subject.jobId) === 0 && !granted) {
          return ask(
            "This job has used all its attempts, and the lead would try it once more. Reply if you want that.",
            decision.text,
          );
        }
        if (jobs.needsMoreThanTime(subject.jobId) && !granted) {
          return ask(
            "This job ran out of time even with twice as long, and the lead would try it once more as it is. Reply if you want that.",
            decision.text,
          );
        }
        jobs.retryWithGuidance(subject.jobId, run.version, decision.text!, granted);
      } else {
        goals.say(subject.goalId, decision.text!, now, by);
      }
      break;
    case "split":
      if (!("jobId" in subject)) {
        return instead("a plan cannot be split");
      }
      if (goals.splitProblem(subject.jobId)) {
        return instead(goals.splitProblem(subject.jobId)!);
      }
      goals.splitJob(subject.jobId, decision.jobs!, now);
      break;
  }

  lead.settleRun(run.id, "applied", decision.action);

  return "applied";
}

function goalOf(run: LeadRun): string {
  if (!("goalId" in run.subject)) {
    throw new Error("This decision is about a job, not a goal");
  }

  return run.subject.goalId;
}

function approvePlan(goals: GoalStore, goalId: string, now: number): void {
  const plan = goals.latestPlan(goalId)!.plan;

  if (plan.phases) {
    goals.approvePhases(goalId, plan, now);
  } else {
    goals.approve(goalId, plan, {}, now);
  }
}
