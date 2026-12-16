import type { Job } from "../../jobs/model";

// The board shows six stages. The ten job states are unchanged underneath.
export const stages = [
  { id: "plan", label: "Plan", hint: "Held until you release them" },
  { id: "queued", label: "Queued", hint: "Waiting for a worker" },
  { id: "run", label: "Run", hint: "An agent is working" },
  { id: "check", label: "Check", hint: "Checking the result" },
  { id: "review", label: "Review", hint: "Ready for you" },
  { id: "done", label: "Done", hint: "Finished" },
] as const;

export type StageId = (typeof stages)[number]["id"];

/** The job's state as people read it. */
export function stateText(job: Pick<Job, "state" | "held" | "parked" | "withLead">): string {
  if (job.parked) {
    return job.withLead ? "waiting" : "waiting for you";
  }

  return job.held ? "held" : job.state;
}

// Failed, stopped and interrupted jobs are not on the board: they have no stage.
export function stageOf(job: Job): StageId | null {
  // Its agent gave its place back and goes on once its question is answered.
  if (job.parked) {
    return "run";
  }

  switch (job.state) {
    case "queued":
      return job.held ? "plan" : "queued";
    case "claimed":
    case "working":
    case "waiting":
      return "run";
    case "verifying":
      return "check";
    case "ready":
      return "review";
    case "done":
      return "done";
    default:
      return null;
  }
}
