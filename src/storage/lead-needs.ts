import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { type LeadKind, leadLimits } from "../lead/decision.ts";
import { isParked } from "./jobs.ts";
import type { LeadQuestion, LeadSubject } from "./lead.ts";
import { undeliveredWork } from "./undelivered.ts";

// Works out, from what is stored, what in the lead's repositories waits for a decision. Nothing is remembered between
// looks, so a restart loses nothing.

export type PullTarget = { owner: string; name: string; number: number };

/** A decision the lead agent is to make. */
export type LeadNeed = {
  kind: LeadKind;
  subject: LeadSubject;
  version: number;
  generation: number | null;
  headSha: string | null;
  pull: PullTarget | null;
};

/** What code does by itself, with no agent. */
export type RoutineStep = {
  step: "fix_conflict" | "redeliver" | "finish" | "park_question";
  jobId: string;
  version: number;
};

export type LeadWork = { needs: LeadNeed[]; steps: RoutineStep[]; questions: LeadQuestion[] };

// A conflict that keeps coming back is for the owner.
const conflictFixes = 3;

const jobRow = z.object({
  id: z.string(),
  state: z.enum(["ready", "waiting", "failed", "interrupted"]),
  version: z.number().int(),
  generation: z.number().int().nullable(),
  owner: z.string(),
  name: z.string(),
  status: z.string().nullable(),
  head_sha: z.string().nullable(),
  pull_request_number: z.number().int().nullable(),
  merge_until: z.number().int().nullable(),
  conflicting: z.number().int().nullable(),
  closed: z.number().int().nullable(),
  detail: z.string().nullable(),
  goal_id: z.string().nullable(),
  goal_state: z.string().nullable(),
  discussing: z.number().int().nullable(),
  goal_archived: z.number().int().nullable(),
});
const planRow = z.object({
  id: z.string(),
  version: z.number().int(),
  generation: z.number().int(),
  new_project: z.number().int(),
  product: z.number().int(),
  // The owner wrote to the planner and has not handed the plan over since.
  owner_wrote: z.number().int(),
});

const unsettled = (subject: string) => `
  AND NOT EXISTS (SELECT 1 FROM lead_runs r WHERE r.subject = ${subject} AND r.state IN ('queued', 'reported'))
  AND NOT EXISTS (SELECT 1 FROM lead_items i WHERE i.subject = ${subject} AND i.state = 'open')`;

// A person's own change of a job, as against one by a worker, the lead or the factory.
const byOwner = `e.type = 'state_changed' AND json_extract(e.data, '$.by') IS NULL
  AND json_extract(e.data, '$.step') IS NULL AND json_extract(e.data, '$.automatic') IS NULL AND (
    json_extract(e.data, '$.to') = 'stopped'
    OR (json_extract(e.data, '$.from') IN ('ready', 'done', 'failed', 'stopped', 'interrupted')
      AND json_extract(e.data, '$.to') = 'queued')
  )`;

/** The job's version when the owner last acted on it, or 0. What the lead did before that no longer counts. */
export function ownerActedAt(db: DatabaseSync, jobId: string): number {
  return z
    .object({ at: z.number().int() })
    .parse(
      db
        .prepare(`SELECT COALESCE(MAX(e.sequence), 0) AS at FROM job_events e WHERE e.job_id = ? AND ${byOwner}`)
        .get(jobId),
    ).at;
}

/** How often code took this step on a job since the owner last acted on it or answered about it. */
function stepsTaken(db: DatabaseSync, jobId: string, step: RoutineStep["step"]): number {
  const { at } = z
    .object({ at: z.number() })
    .parse(db.prepare("SELECT COALESCE((SELECT at FROM lead_resets WHERE subject = ?), 0) AS at").get(`job:${jobId}`));

  return z.object({ n: z.number().int() }).parse(
    db
      .prepare(`
        SELECT COUNT(*) AS n FROM job_events e
        WHERE e.job_id = ? AND json_extract(e.data, '$.step') = ? AND e.sequence > ? AND e.created_at > ?
      `)
      .get(jobId, step, ownerActedAt(db, jobId), new Date(at).toISOString()),
  ).n;
}

/**
 * Whether the owner answered in words about the job or plan as it is now, and the lead has not looked since. What code
 * would ask is then for the lead to settle with those words.
 */
export function repliedSince(db: DatabaseSync, subject: string, version: number): boolean {
  return Boolean(
    db
      .prepare(`
      SELECT 1 FROM lead_items WHERE subject = ? AND state = 'replied' AND version = ?
        AND closed_at >= COALESCE((SELECT MAX(created_at) + 1 FROM lead_runs WHERE subject = ?), 0)
    `)
      .get(subject, version, subject),
  );
}

function latestQuestion(db: DatabaseSync, jobId: string) {
  const row = db
    .prepare("SELECT question, answer, secrets FROM job_questions WHERE job_id = ? ORDER BY id DESC LIMIT 1")
    .get(jobId);

  return row
    ? z.object({ question: z.string(), answer: z.string().nullable(), secrets: z.string().nullable() }).parse(row)
    : null;
}

export function leadWork(db: DatabaseSync, now: number, mergeGiveUps: (subject: LeadSubject) => number): LeadWork {
  const work: LeadWork = { needs: [], steps: [], questions: [] };
  const jobs = db
    .prepare(`
    SELECT j.id, j.state, j.version, r.owner, r.name, d.status, d.head_sha, d.pull_request_number, d.merge_until,
      d.conflicting, d.closed, d.detail, g.id AS goal_id, g.state AS goal_state, MAX(g.discussing, g.product) AS discussing, g.archived AS goal_archived,
      (SELECT MAX(generation) FROM job_attempts WHERE job_id = j.id) AS generation
    FROM jobs j
    JOIN repositories r ON r.id = j.repository_id AND r.lead_enabled = 1 AND r.removed = 0
    LEFT JOIN job_deliveries d ON d.job_id = j.id
      AND d.generation = (SELECT MAX(generation) FROM job_attempts WHERE job_id = j.id)
    LEFT JOIN goals g ON g.planner_job_id = j.id
    WHERE j.lead = 0 AND j.archived = 0 AND j.held = 0 AND j.state IN ('ready', 'waiting', 'failed', 'interrupted')
      ${unsettled("'job:' || j.id")}
    ORDER BY j.created_at, j.rowid LIMIT 200
  `)
    .all()
    .map((row) => jobRow.parse(row));

  for (const job of jobs) {
    lookAtJob(db, job, work, mergeGiveUps);
  }

  const plans = db
    .prepare(`
    SELECT g.id, p.version, g.new_project, g.product,
      (SELECT generation FROM goal_plans WHERE goal_id = g.id ORDER BY id DESC LIMIT 1) AS generation,
      EXISTS (
        SELECT 1 FROM goal_messages m WHERE m.goal_id = g.id AND m.author = 'you' AND m.by_lead = 0
          AND m.id > g.handed_over_after
      ) AS owner_wrote
    FROM goals g
    JOIN repositories r ON r.id = g.repository_id AND r.lead_enabled = 1 AND r.removed = 0
    JOIN jobs p ON p.id = g.planner_job_id AND p.state IN ('ready', 'done')
    WHERE g.state = 'draft' AND g.discussing = 0 AND g.archived = 0
      AND EXISTS (SELECT 1 FROM goal_plans WHERE goal_id = g.id)
      ${unsettled("'goal:' || g.id")}
    ORDER BY g.created_at, g.rowid LIMIT 200
  `)
    .all()
    .map((row) => planRow.parse(row));

  for (const plan of plans) {
    const subject = { goalId: plan.id };

    if (plan.product) {
      work.questions.push({
        subject,
        kind: "plan",
        question:
          "This is the brief for a product and the goals that build it. Approve it on the goal's page, or reply to change it.",
        reason: "What the product is, is yours to decide.",
      });
    } else if (plan.new_project) {
      work.questions.push({
        subject,
        kind: "plan",
        question: "This plan creates a new repository. Approve it on the goal's page if you want it.",
        reason: "A new project always waits for you.",
      });
    } else if (plan.owner_wrote) {
      work.questions.push({
        subject,
        kind: "plan",
        question: "You wrote to the planner about this plan. Approve it, or let the lead decide.",
        reason: "A plan you are talking about is yours to approve.",
      });
    } else {
      work.needs.push({
        kind: "plan",
        subject,
        version: plan.version,
        generation: plan.generation,
        headSha: null,
        pull: null,
      });
    }
  }

  const parked = db
    .prepare(`
    SELECT j.id, j.version FROM lead_items i JOIN jobs j ON j.id = i.subject_job_id AND j.state = 'waiting'
    WHERE i.state = 'open' AND i.kind = 'question' AND i.created_at <= ?
  `)
    .all(now - leadLimits.questionWaitMs)
    .map((row) => z.object({ id: z.string(), version: z.number().int() }).parse(row));

  for (const job of parked) {
    if (latestQuestion(db, job.id)?.answer === null) {
      work.steps.push({ step: "park_question", jobId: job.id, version: job.version });
    }
  }

  return work;
}

function lookAtJob(
  db: DatabaseSync,
  job: z.output<typeof jobRow>,
  work: LeadWork,
  mergeGiveUps: (subject: LeadSubject) => number,
): void {
  const subject = { jobId: job.id };
  const need = (kind: LeadKind, about: LeadSubject = subject): LeadNeed => ({
    kind,
    subject: about,
    version: job.version,
    generation: job.generation,
    headSha: null,
    pull: null,
  });
  const step = (name: RoutineStep["step"]) => work.steps.push({ step: name, jobId: job.id, version: job.version });
  const ask = (kind: LeadKind, question: string, reason: string, about: LeadSubject = subject) => {
    // A reply to an agent's question goes to that agent, so only the others are the lead's.
    if (kind !== "question" && repliedSince(db, `job:${job.id}`, job.version)) {
      work.needs.push(need(kind, about));
    } else {
      work.questions.push({ subject: about, kind, question, reason });
    }
  };

  if (job.state === "waiting" || isParked(db, job.id)) {
    const open = latestQuestion(db, job.id);

    if (!open || open.answer !== null) {
      return;
    }

    if (open.secrets) {
      ask("question", open.question, "The agent asks for a secret, and only you can give one.");
    } else if (job.discussing) {
      ask("question", open.question, "You are still talking this goal through with its planner.");
    } else {
      work.needs.push(need("question"));
    }

    return;
  }

  if (job.state === "failed" || job.state === "interrupted") {
    if (!job.goal_id) {
      work.needs.push(need("failure"));
      return;
    }

    const goal = { goalId: job.goal_id };
    const settled = db.prepare(`SELECT 1 FROM goals g WHERE g.id = ? ${unsettled("'goal:' || g.id")}`).get(job.goal_id);

    if (job.goal_state !== "draft" || job.goal_archived || !settled) {
      return;
    }

    if (job.discussing) {
      ask("failure", "The planner failed while you were talking this goal through.", "The talk is yours.", goal);
    } else {
      work.needs.push(need("failure", goal));
    }

    return;
  }

  // A planner's job is only passing through Review. One with a merge under way is already decided.
  if (job.goal_id || job.merge_until !== null) {
    return;
  }

  if (job.status === "merged") {
    step("finish");
  } else if (job.status === "no_changes") {
    work.needs.push(need("review"));
  } else if (job.status === "failed") {
    const undelivered = undeliveredWork(db, job.id);

    if (undelivered?.holdsSecret) {
      ask("review", "The work holds the value of a secret, so it was not pushed.", "Secrets always wait for you.");
    } else if (undelivered && stepsTaken(db, job.id, "redeliver") === 0) {
      step("redeliver");
    } else {
      ask("review", "The finished work could not be delivered.", "Sending it again did not help.");
    }
  } else if (job.status === null || job.pull_request_number === null || job.head_sha === null) {
    ask("review", "This job is finished, but there is no pull request to review.", "Its work was not delivered.");
  } else if (job.closed) {
    ask(
      "review",
      "The pull request was closed without merging.",
      "Someone closed it, so it is not the lead's to open.",
    );
  } else if (job.conflicting) {
    if (stepsTaken(db, job.id, "fix_conflict") < conflictFixes) {
      step("fix_conflict");
    } else {
      ask("review", "The pull request keeps conflicting with the main branch.", "Fixing it did not last.");
    }
  } else if (mergeGiveUps(subject) >= leadLimits.mergeGiveUps) {
    ask(
      "review",
      "The work was approved, but its pull request does not merge.",
      `Two merges were given up. ${job.detail ?? ""}`,
    );
  } else {
    work.needs.push({
      ...need("review"),
      headSha: job.head_sha,
      pull: { owner: job.owner, name: job.name, number: job.pull_request_number },
    });
  }
}
