import {
  type ChangedFiles,
  type CheckResults,
  failedNames,
  type PublishTarget,
  type PullRequestClient,
} from "../delivery/providers.ts";
import { leadLimits } from "../lead/decision.ts";
import { stopMatches, tooManyFiles } from "../lead/stops.ts";
import { openDatabase } from "../storage/database.ts";
import { GoalStore } from "../storage/goals.ts";
import { JobStore } from "../storage/jobs.ts";
import { type LeadRun, LeadStore } from "../storage/lead.ts";
import { applyDecision, type LeadFacts } from "../storage/lead-apply.ts";
import type { LeadNeed, RoutineStep } from "../storage/lead-needs.ts";
import { RepositoryStore } from "../storage/repositories.ts";
import { leadMaterialFor, type ReviewFacts } from "./lead-material.ts";

// The lead agent's loop on the server: finds what waits for a decision, starts the agent on it with what it needs to
// know, and carries out what it decided. No tokens are spent here.

export type LeadClient = Pick<
  PullRequestClient,
  "look" | "checks" | "changedFiles" | "workflowSecrets" | "close" | "retryFailedChecks"
>;

// How long a pull request without any checks is given for them to appear.
const checksAppearMs = 5 * 60_000;
// One pull request is looked at this often while its checks run.
const lookEveryMs = 20_000;

export type LeadRound = { run: () => Promise<void>; close: () => void };

// A goal that was finished longer ago than this is no news, such as when the lead is switched on.
const finishedNewsMs = 60 * 60_000;
const limitQuietMs = 5 * 60 * 60_000;

export function createLeadRound(
  databasePath: string,
  options: { client: () => LeadClient | null; now?: () => number; secretKey?: Buffer },
): LeadRound {
  const now = options.now ?? Date.now;
  // One connection for all of them, so a decision is carried out in one transaction.
  const db = openDatabase(databasePath);
  const jobs = new JobStore(db);
  const goals = new GoalStore(db);
  const repositories = new RepositoryStore(databasePath);
  const lead = new LeadStore(db, { now, secretKey: options.secretKey });
  const stores = { jobs, goals, lead };
  const looked = new Map<string, number>();
  let running = false;

  const targetOf = (repositoryId: string): { target: PublishTarget; branch: string } => {
    const { provider, owner, name, defaultBranch } = repositories.get(repositoryId)!;

    return { target: { provider, owner, name }, branch: defaultBranch };
  };

  /** One subject's trouble must not hold up the others; it is looked at again on the next round. */
  const each = async <T>(items: readonly T[], what: string, act: (item: T) => Promise<void> | void) => {
    for (const item of items) {
      try {
        await act(item);
      } catch (error) {
        console.error(`[lead] ${what} failed: ${error instanceof Error ? error.name : "unknown error"}`);
      }
    }
  };

  const takeStep = ({ step, jobId, version }: RoutineStep) => {
    if (step === "fix_conflict") {
      jobs.fixConflicts(jobId, version, { step: true });
    } else if (step === "redeliver") {
      jobs.redeliver(jobId, version, { step: true });
    } else if (step === "finish") {
      jobs.finishMerged(jobId, version);
    } else {
      jobs.parkQuestion(jobId, version, now());
    }
    console.log(`[lead] ${step.replace("_", " ")}: job ${jobId}`);
  };

  const askAboutChecks = (need: LeadNeed, question: string, unchecked?: string[]) =>
    lead.ask({
      subject: need.subject,
      kind: "review",
      about: lead.aboutOf(need.subject, "review", need.headSha),
      unchecked,
      question,
      reason: "The lead agent reviews work once its checks have finished.",
    });

  /** What GitHub says about the work to review, or null when it is not time yet or someone else has to act. */
  const reviewFacts = async (need: LeadNeed, jobId: string): Promise<ReviewFacts | null> => {
    const at = now();

    if (at - (looked.get(jobId) ?? Number.NEGATIVE_INFINITY) < lookEveryMs) {
      return null;
    }

    looked.set(jobId, at);
    const waited = at - jobs.deliveries(jobId)[0].createdAt;
    const { target } = targetOf(jobs.get(jobId)!.repositoryId);
    const generation = need.generation!;

    try {
      const client = options.client();

      if (!client) {
        throw new Error("There is no GitHub token");
      }

      const pull = await client.look(target, need.pull!.number);

      if (pull.state === "merged") {
        jobs.markMerged(jobId, generation);
        return null;
      }

      if (pull.state === "closed" || pull.conflicting) {
        jobs.markClosed(jobId, generation, pull.state === "closed");
        jobs.markConflicting(jobId, generation, pull.conflicting);
        return null;
      }

      if (pull.headSha !== need.headSha) {
        // Someone pushed to the branch. What is reviewed, and then merged, is what is on it now.
        jobs.moveHead(jobId, generation, pull.headSha, at);
        looked.delete(jobId);
        return null;
      }

      const checks = await client.checks(target, need.headSha);

      // Before anyone spends time on a red check, or is asked about it, it gets a second try. Where that cannot be
      // done, such as without the permission for it, the failure stands.
      if (checks.state === "failed" || checks.state === "running") {
        if (await client.retryFailedChecks(target, need.headSha!, at).catch(() => false)) {
          return null;
        }
      }

      // The owner was asked about the checks and answered in words: the lead goes on with those.
      const answered =
        lead.replied(need.subject, need.version) ||
        (checks.state === "none" && lead.answeredUnchecked(need.subject, need.headSha, []));

      // One that failed while others run is looked at with them, so the owner is asked about all of it at once.
      if ((checks.state === "running" || checks.unfinished) && !answered) {
        if (waited >= leadLimits.checksWaitMs) {
          askAboutChecks(need, "The checks of this pull request have not finished for an hour.");
        }
        return null;
      }

      if (checks.state === "none" && !answered) {
        if (waited >= checksAppearMs) {
          askAboutChecks(
            need,
            "No checks ran on this pull request, so nothing shows that the work is sound. Merge it anyway?",
            [],
          );
        }
        return null;
      }

      return { checks, changed: await client.changedFiles(target, need.pull!.number) };
    } catch (error) {
      if (waited >= leadLimits.checksWaitMs) {
        askAboutChecks(need, "The pull request could not be read from GitHub for an hour.");
        return null;
      }
      throw error;
    }
  };

  const start = async (need: LeadNeed) => {
    if (lead.runsLeftToday() === 0) {
      // Days are counted in UTC, so this is told once a day.
      lead.alert("lead_paused", new Date(now()).toISOString().slice(0, 10));
      return;
    }

    const facts = need.pull && "jobId" in need.subject ? await reviewFacts(need, need.subject.jobId) : null;

    if (need.pull && !facts) {
      return;
    }

    const id = lead.queueRun({
      subject: need.subject,
      kind: need.kind,
      version: need.version,
      ...(need.generation === null ? {} : { generation: need.generation }),
      ...(need.headSha === null ? {} : { headSha: need.headSha }),
      material: leadMaterialFor(stores, need, facts),
    });

    if (id) {
      console.log(`[lead] ${need.kind} queued`);
    }
  };

  /** Read again just before acting: the review may have taken a while, and the rules look at what would ship. */
  const factsFor = async (run: LeadRun): Promise<LeadFacts> => {
    if (run.headSha === null || !("jobId" in run.subject)) {
      return { headSha: null, matches: [], checks: "none", failed: [] };
    }

    const client = options.client();
    const job = jobs.get(run.subject.jobId);
    const number = jobs.deliveries(run.subject.jobId)[0]?.pullRequestNumber;

    if (!client || !job || !number) {
      throw new Error("The pull request cannot be read");
    }

    const { target, branch } = targetOf(job.repositoryId);
    const pull = await client.look(target, number);

    if (pull.state !== "open" || pull.headSha !== run.headSha) {
      return { headSha: pull.state === "open" ? pull.headSha : null, matches: [], checks: "none", failed: [] };
    }

    const checks: CheckResults = await client.checks(target, run.headSha);
    const changed: ChangedFiles = await client.changedFiles(target, number);
    const usesSecrets = changed.files?.some(({ path }) => path.startsWith(".github/")) ?? false;
    const matches = changed.files
      ? stopMatches(changed.files, usesSecrets ? await client.workflowSecrets(target, branch) : new Set())
      : [tooManyFiles(run.headSha)];

    // A check that started again has not passed. The merge waits for it, as it does for any other.
    return {
      headSha: pull.headSha,
      matches,
      checks: checks.state === "running" ? "passed" : checks.state,
      failed: failedNames(checks),
    };
  };

  const carryOut = async (run: LeadRun) => {
    let facts: LeadFacts;

    try {
      facts = await factsFor(run);
    } catch (error) {
      if (now() - run.createdAt >= leadLimits.checksWaitMs) {
        lead.giveUp(run.id, "The pull request could not be read from GitHub for an hour.");
        return;
      }
      throw error;
    }

    const outcome = applyDecision(db, run.id, facts, now());

    if ("jobId" in run.subject) {
      looked.delete(run.subject.jobId);
    }
    console.log(`[lead] ${run.kind} ${outcome}`);
  };

  const closeReplaced = async () => {
    const waiting = jobs.replacedPullRequests();
    const client = waiting.length ? options.client() : null;

    if (!client) {
      return;
    }

    await each(waiting, "Closing a replaced pull request", async (item) => {
      await client.close(
        { provider: "github", owner: item.owner, name: item.name },
        item.number,
        "The work was split into smaller jobs, which replace this pull request. The branch is kept.",
      );
      jobs.markClosed(item.jobId, item.generation, true);
    });
  };

  /** What the owner hears about besides questions. */
  const tell = () => {
    for (const { id, at } of goals.finishedSince(now() - finishedNewsMs)) {
      lead.alert("goal_finished", id, id, at);
    }

    // An agent that does not say when it resets is tried every half hour, which is not news each time.
    if (lead.waitingForLimit().length && !lead.alertedSince("lead_limit", now() - limitQuietMs)) {
      lead.alert("lead_limit", String(now()));
    }
  };

  const round = async () => {
    lead.standDown();
    lead.closeSettled();
    lead.retryFailedRuns();
    await each(lead.reported(), "Carrying out a decision", carryOut);

    const work = lead.work();
    await each(work.steps, "A routine step", takeStep);
    await each(work.questions, "Asking the owner", (question) => void lead.ask(question));
    await each(work.needs, "Starting a decision", start);
    await closeReplaced();
    tell();
  };

  return {
    run: async () => {
      if (running) {
        return;
      }

      running = true;

      try {
        await round();
      } finally {
        running = false;
      }
    },
    close: () => {
      repositories.close();
      db.close();
    },
  };
}
