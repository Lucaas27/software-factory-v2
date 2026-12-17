import { type ChangedFiles, type CheckResults, failedNames } from "../delivery/providers.ts";
import type { GoalPlan } from "../goals/plan.ts";
import { type LeadMaterial, leadLimits, maxLeadImageData, maxLeadImages } from "../lead/decision.ts";
import { maxImageBytes, proofName } from "../proofs/model.ts";
import type { GoalStore } from "../storage/goals.ts";
import type { JobStore } from "../storage/jobs.ts";
import type { LeadStore } from "../storage/lead.ts";
import type { LeadNeed } from "../storage/lead-needs.ts";

// Collects what the lead agent is given to judge. It has no way to ask the factory for more, so everything that bears
// on the decision goes in here. The code itself is in its copy of the repository.

export type MaterialStores = { jobs: JobStore; goals: GoalStore; lead: LeadStore };
export type ReviewFacts = { checks: CheckResults; changed: ChangedFiles };

type Section = LeadMaterial["sections"][number];
type Image = LeadMaterial["images"][number];

const smallTypes = new Set(["docs", "test", "ci", "chore"]);
const maxSection = 24_000;
const maxProof = 8_000;

const cut = (text: string, max = maxSection) => (text.length > max ? `${text.slice(0, max)}\n(cut off here)` : text);
// The end of a log says more than its beginning.
const tail = (text: string, max = maxSection) =>
  text.length > max ? `(cut off before here)\n${text.slice(-max)}` : text;

export function leadMaterialFor(stores: MaterialStores, need: LeadNeed, facts: ReviewFacts | null): LeadMaterial {
  const { title, small, sections, images } =
    "jobId" in need.subject
      ? aboutJob(stores, need, need.subject.jobId, facts)
      : aboutGoal(stores, need, need.subject.goalId);

  return {
    title: title.slice(0, 300),
    small,
    sections: [...sections, limitsLeft(stores, need), ownerSaid(stores, need)].filter(
      (section) => section.text.trim() !== "",
    ),
    images,
  };
}

function aboutJob(
  { jobs, goals, lead }: MaterialStores,
  need: LeadNeed,
  id: string,
  facts: ReviewFacts | null,
): { title: string; small: boolean; sections: Section[]; images: Image[] } {
  const job = jobs.get(id)!;
  // A planner's job belongs to the goal it plans.
  const goal = goals.ofJob(id) ?? goals.forPlannerJob(id);
  const notes = jobs
    .notes(id)
    .filter((note) => need.kind === "failure" || note.generation === need.generation)
    .map((note) => `[attempt ${note.generation}, ${note.source}] ${note.text}`)
    .join("\n");
  const said = jobs.reviewNotes(id);
  const question = jobs.question(id);
  const deliveries = jobs.deliveries(id);
  const kept = need.kind === "review" ? proofs(jobs, id, need.generation) : { text: "", images: [] };
  const sections: Section[] = [
    { heading: "Ticket", text: cut(`#${job.number} ${job.title} (${job.changeType})\n\n${job.description}`) },
    { heading: "The goal it is part of", text: goal ? cut(`${goal.title}\n\n${goal.description}`) : "" },
  ];

  if (facts) {
    sections.push(
      {
        heading: "Changed files",
        text: facts.changed.files
          ? cut(
              `${facts.changed.changedLines} changed lines\n${facts.changed.files.map((file) => file.path).join("\n")}`,
            )
          : `${facts.changed.changedLines} changed lines, in more than 300 files`,
      },
      {
        heading: "Results of the checks",
        text: describeChecks(
          facts.checks,
          need.headSha !== null && lead.answeredUnchecked(need.subject, need.headSha, failedNames(facts.checks)),
        ),
      },
    );
  }

  if (need.kind === "question") {
    sections.push({ heading: "The agent's question", text: question?.question ?? "" });
  } else if (question?.answer) {
    sections.push({ heading: "Its last question and the answer", text: `${question.question}\n\n${question.answer}` });
  }

  sections.push(
    {
      heading: "What the agent was unsure about",
      text: said
        .filter((note) => note.kind === "unsure" && note.generation === need.generation)
        .map((note) => note.text)
        .join("\n\n"),
    },
    {
      heading: "Feedback given before, oldest first",
      text: cut(
        said
          .filter((note) => note.kind === "rework")
          .map((note) => `After attempt ${note.generation}, from ${note.byLead ? "you" : "the owner"}: ${note.text}`)
          .join("\n\n"),
      ),
    },
    { heading: "Notes of the attempts", text: tail(notes) },
    { heading: "Proofs the agent kept", text: kept.text },
    {
      heading: "What happened to its work",
      text: deliveries
        .slice(0, 3)
        .map((delivery) => `Attempt ${delivery.generation}: ${delivery.status}. ${delivery.detail}`)
        .join("\n"),
    },
  );

  return {
    title: job.title,
    small:
      smallTypes.has(job.changeType) &&
      facts?.changed.files != null &&
      facts.changed.changedLines < leadLimits.smallChangeLines,
    sections,
    images: kept.images,
  };
}

function aboutGoal(
  { goals, jobs }: MaterialStores,
  need: LeadNeed,
  id: string,
): { title: string; small: boolean; sections: Section[]; images: Image[] } {
  const goal = goals.summary(id)!;
  const parent = goal.parentId ? goals.get(goal.parentId) : null;
  const plan = goals.latestPlan(id);
  const talk = goals
    .messages(id)
    .map((message) => `${message.author === "planner" ? "Planner" : message.byLead ? "You" : "Owner"}: ${message.text}`)
    .join("\n\n");
  const sections: Section[] = [
    { heading: "The goal", text: cut(`${goal.title}\n\n${goal.description}`) },
    {
      heading: "The larger goal it is a phase of",
      text: parent ? cut(`${parent.title}\n\n${parent.description}`) : "",
    },
    {
      heading: "GitHub issues it was given",
      text: goals
        .issuesOf(id)
        .map((issue) => `#${issue.number} ${issue.title}`)
        .join("\n"),
    },
    { heading: "The plan", text: plan ? cut(describePlan(plan.plan), 50_000) : "" },
    { heading: "What was said to and by the planner", text: tail(talk) },
  ];

  if (need.kind === "failure" && goal.plannerJobId) {
    const notes = jobs.notes(goal.plannerJobId).map((note) => `[attempt ${note.generation}] ${note.text}`);
    sections.push({ heading: "Notes of the planner's runs", text: tail(notes.join("\n")) });
  }

  return { title: goal.title, small: false, sections, images: [] };
}

function describeChecks(checks: CheckResults, answered: boolean): string {
  if (checks.state === "passed") {
    return "All passed.";
  }

  if (checks.state === "running") {
    return "They have not finished.";
  }

  const rule = answered
    ? "The owner was asked about merging this commit anyway, and their answer is below. Merge it if they said so, and do not ask again."
    : "If the work is right and that is not its fault, choose merge: the factory then asks the owner whether to merge it anyway.";

  if (checks.state === "none") {
    return `No checks ran. ${rule}`;
  }

  return [
    `${checks.unclear ? "They did not all pass." : "At least one failed, on a second try too where that was possible."} ${rule}`,
    ...checks.failed.map((check) => `- ${check.name}: ${check.summary}`),
  ].join("\n");
}

function describePlan(plan: GoalPlan): string {
  const items = plan.phases
    ? plan.phases.map((phase, index) => `Phase ${index + 1}: ${phase.title}\n${phase.description}`)
    : plan.jobs.map((job, index) =>
        [
          `Job ${index + 1}: ${job.title} (${job.changeType})`,
          job.outcome,
          job.description,
          ...job.acceptanceCriteria.map((item) => `- ${item}`),
          job.dependsOn.length ? `Waits for job ${job.dependsOn.map((at) => at + 1).join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );

  return [plan.summary, ...items].join("\n\n");
}

/** The attempt's proofs in words, and its screenshots for the lead to open. */
function proofs(jobs: JobStore, id: string, generation: number | null): { text: string; images: Image[] } {
  const images: Image[] = [];
  const text = jobs
    .proofs(id)
    .filter((proof) => proof.generation === generation)
    .slice(0, 10)
    .map((proof) => {
      if (proof.kind === "image") {
        const image = images.length < maxLeadImages ? leadImage(jobs, id, proof, images) : null;

        if (!image) {
          return `${proof.name}: a picture, which is not shown here`;
        }

        images.push(image);

        return `${proof.name}: a picture, in images/${proof.name}`;
      }

      const found = jobs.proof(id, proof.id);

      return `${proof.name}:\n${found ? cut(new TextDecoder().decode(found.bytes), maxProof) : ""}`;
    })
    .join("\n\n")
    .slice(0, 50_000);

  return { text, images };
}

/** A screenshot the lead can be given, or null when it is too large or its name would not make a plain file name. */
function leadImage(
  jobs: JobStore,
  id: string,
  proof: { id: string; name: string },
  taken: readonly Image[],
): Image | null {
  if (!proofName.safeParse(proof.name).success || taken.some((image) => image.name === proof.name)) {
    return null;
  }

  const found = jobs.proof(id, proof.id);

  if (!found || found.bytes.byteLength > maxImageBytes) {
    return null;
  }

  const data = Buffer.from(found.bytes).toString("base64");

  return data.length <= maxLeadImageData ? { name: proof.name, data } : null;
}

function limitsLeft({ lead, jobs, goals }: MaterialStores, need: LeadNeed): Section {
  const counts = lead.counts(need.subject);
  const left = (used: number, max: number, what: string) =>
    used >= max
      ? `You cannot ${what} any more.`
      : `You can ${what} ${max - used} more time${max - used === 1 ? "" : "s"}.`;
  const lines: string[] = [];

  if (need.kind === "review") {
    lines.push(left(counts.sendBacks, leadLimits.sendBacks, "send this work back"));
    lines.push(need.pull ? "It has a pull request, so it is merged, not accepted." : "It has no pull request.");
  } else if (need.kind === "plan") {
    lines.push(left(counts.planChanges, leadLimits.planChanges, "ask for changes to this plan"));
  } else if (need.kind === "failure") {
    lines.push(left(counts.retries, leadLimits.retries, "try this again"));
    const problem = "jobId" in need.subject ? goals.splitProblem(need.subject.jobId) : "a plan cannot be split";
    lines.push(problem ? `You cannot split it: ${problem}.` : "You can split it.");

    if ("jobId" in need.subject && jobs.needsMoreThanTime(need.subject.jobId)) {
      lines.push(
        "The job ran out of time even with twice as long, so it is too large as it stands: split it if you can. " +
          "Trying it again as it is asks the owner.",
      );
    }

    if ("jobId" in need.subject && jobs.attemptsLeft(need.subject.jobId) === 0) {
      lines.push(
        lead.grantsAttempt(need.subject.jobId)
          ? "The job has used all its attempts, but the owner answered you since the last one, so it can be tried once more."
          : "The job has used all its attempts, so it can be tried again only if the owner says so. A retry asks them.",
      );
    }
  }

  return { heading: "What you can still do", text: lines.join("\n") };
}

function ownerSaid({ lead }: MaterialStores, need: LeadNeed): Section {
  return {
    heading: "What the owner answered when you asked",
    text: cut(
      lead
        .answered(need.subject)
        .map(
          (item) => `You asked: ${item.question}\n${item.reply ? `The owner: ${item.reply}` : "The owner allowed it."}`,
        )
        .join("\n\n"),
    ),
  };
}
