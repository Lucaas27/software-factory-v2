import { z } from "zod";
import { changeType, isJobBranch } from "../../delivery/conventional";
import { deliveryReport } from "../../delivery/report";
import { type Job, jobState } from "../../jobs/model";
import { sessionFetch } from "../session-fetch";

const jobSchema = z.object({
  id: z.string().uuid(),
  repositoryId: z.string(),
  title: z.string(),
  description: z.string(),
  provider: z.enum(["claude", "codex", "copilot"]),
  workerId: z.string().nullable(),
  changeType: changeType,
  state: jobState,
  version: z.number().int().positive(),
  createdAt: z.string(),
});

const handoffSchema = z.object({
  workerId: z.string(),
  generation: z.number().int().positive(),
  branch: z.string(),
  delivery: deliveryReport.extend({ generation: z.number().int(), createdAt: z.number() }).nullable().optional(),
});

export type JobHandoff = z.infer<typeof handoffSchema>;

export class JobActionsApiError extends Error {
  readonly ambiguous: boolean;

  constructor(
    public readonly status: number | null,
    public readonly code: string | null = null,
    detail?: string,
  ) {
    super(
      code === "retry_limit" && detail
        ? detail
        : status === 401 || status === 403
          ? "This request was not authorized. Sign in again and use the same site origin."
          : status === 404
            ? "This job or its handoff no longer exists. Refresh the job."
            : status === 409
              ? "This job changed or cannot be moved to that state. Refresh it before trying again."
              : status === 400 || status === 415
                ? "The request was rejected. Refresh the job and try a valid action."
                : "The request could not be completed. Its outcome may be unknown; refresh the job before trying again.",
    );
    this.name = "JobActionsApiError";
    this.ambiguous = status === null || status >= 500;
  }
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await sessionFetch(path, {
      ...init,
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
    });
  } catch {
    throw new JobActionsApiError(null);
  }
  if (!response.ok) {
    let code: string | null = null;
    let detail: string | undefined;

    try {
      const body = z
        .object({ error: z.object({ code: z.string(), message: z.string() }) })
        .parse(await response.json());
      code = body.error.code;
      detail = body.error.message;
    } catch {
      // Keep the generic message for the status.
    }

    throw new JobActionsApiError(response.status, code, detail);
  }
  return response;
}

export async function transitionJob(
  job: Job,
  state: Job["state"],
  options: { retryAnyway?: boolean; startOver?: boolean } = {},
): Promise<Job> {
  try {
    const response = await request(`/api/v1/jobs/${encodeURIComponent(job.id)}/state`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        version: job.version,
        state,
        ...(options.retryAnyway ? { retryAnyway: true } : {}),
        ...(options.startOver ? { startOver: true } : {}),
      }),
    });
    const result = z.object({ job: jobSchema }).parse(await response.json());
    if (result.job.id !== job.id || result.job.state !== state || result.job.version !== job.version + 1) {
      throw new Error("Unexpected job response");
    }
    return result.job;
  } catch (error) {
    if (error instanceof JobActionsApiError) {
      throw error;
    }
    throw new JobActionsApiError(null);
  }
}

export async function getJob(jobId: string): Promise<Job> {
  try {
    const response = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}`);
    const result = z.object({ job: jobSchema }).parse(await response.json());

    if (result.job.id !== jobId) {
      throw new Error("Unexpected job response");
    }

    return result.job;
  } catch (error) {
    if (error instanceof JobActionsApiError) {
      throw error;
    }

    throw new JobActionsApiError(null);
  }
}

export async function getJobHandoff(jobId: string): Promise<JobHandoff | null> {
  try {
    const response = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}/handoff`);
    const result = z.object({ handoff: handoffSchema.nullable() }).parse(await response.json());
    if (result.handoff && !isJobBranch(result.handoff.branch, jobId, result.handoff.generation)) {
      throw new Error("Unexpected handoff branch");
    }
    return result.handoff;
  } catch (error) {
    if (error instanceof JobActionsApiError) {
      throw error;
    }
    throw new JobActionsApiError(null);
  }
}

export type JobNote = { id: number; generation: number; source: "worker" | "agent"; text: string; createdAt: number };

export async function getJobNotes(jobId: string): Promise<JobNote[]> {
  try {
    const response = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}/notes`);

    return z
      .object({
        notes: z.array(
          z.object({
            id: z.number().int(),
            generation: z.number().int(),
            source: z.enum(["worker", "agent"]),
            text: z.string(),
            createdAt: z.number().int(),
          }),
        ),
      })
      .parse(await response.json()).notes;
  } catch (error) {
    throw error instanceof JobActionsApiError ? error : new JobActionsApiError(null);
  }
}

export type JobProof = {
  id: string;
  generation: number;
  name: string;
  kind: "image" | "text";
  size: number;
  createdAt: number;
};

export async function getJobProofs(jobId: string): Promise<JobProof[]> {
  try {
    const response = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}/proofs`);

    return z
      .object({
        proofs: z.array(
          z.object({
            id: z.string().uuid(),
            generation: z.number().int(),
            name: z.string(),
            kind: z.enum(["image", "text"]),
            size: z.number().int(),
            createdAt: z.number().int(),
          }),
        ),
      })
      .parse(await response.json()).proofs;
  } catch (error) {
    throw error instanceof JobActionsApiError ? error : new JobActionsApiError(null);
  }
}

export type JobCall = { at: number; connection: string; tool: string; status: "ok" | "refused" | "failed" };

export async function getJobCalls(jobId: string): Promise<JobCall[]> {
  try {
    const response = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}/calls`);

    return z
      .object({
        calls: z.array(
          z.object({
            at: z.number().int(),
            connection: z.string(),
            tool: z.string(),
            status: z.enum(["ok", "refused", "failed"]),
          }),
        ),
      })
      .parse(await response.json()).calls;
  } catch (error) {
    throw error instanceof JobActionsApiError ? error : new JobActionsApiError(null);
  }
}

export function proofUrl(jobId: string, proofId: string): string {
  return `/api/v1/jobs/${encodeURIComponent(jobId)}/proofs/${encodeURIComponent(proofId)}`;
}

export type JobQuestion = {
  generation: number;
  question: string;
  secrets: string[];
  // Who holds each asked name that is already saved: its sites, or null for the agent.
  saved?: Record<string, { hosts: string[]; inBody: boolean } | null>;
  askedAt: number;
  answer: string | null;
  answeredAt: number | null;
  // The lead agent answered it.
  byLead?: true;
};

const questionSchema = z
  .object({
    generation: z.number().int(),
    question: z.string(),
    secrets: z.array(z.string()).default([]),
    saved: z.record(z.string(), z.object({ hosts: z.array(z.string()), inBody: z.boolean() }).nullable()).optional(),
    askedAt: z.number().int(),
    answer: z.string().nullable(),
    answeredAt: z.number().int().nullable(),
    byLead: z.literal(true).optional(),
  })
  .nullable();

export async function getJobQuestion(jobId: string): Promise<JobQuestion | null> {
  try {
    const response = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}/question`);

    return z.object({ question: questionSchema }).parse(await response.json()).question;
  } catch (error) {
    throw error instanceof JobActionsApiError ? error : new JobActionsApiError(null);
  }
}

export async function answerJobQuestion(
  jobId: string,
  answer: string,
  secrets?: { name: string; value: string; hosts?: string[] | null; inBody?: boolean }[],
): Promise<JobQuestion | null> {
  try {
    const response = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}/question`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answer, ...(secrets ? { secrets } : {}) }),
    });

    return z.object({ question: questionSchema }).parse(await response.json()).question;
  } catch (error) {
    throw error instanceof JobActionsApiError ? error : new JobActionsApiError(null);
  }
}

export async function getJobEnvironment(jobId: string): Promise<string[]> {
  try {
    const response = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}/environment`);

    return z.object({ names: z.array(z.string()) }).parse(await response.json()).names;
  } catch (error) {
    throw error instanceof JobActionsApiError ? error : new JobActionsApiError(null);
  }
}

export async function setJobEnvironment(
  jobId: string,
  environment: { name: string; value: string; hosts?: string[]; inBody?: boolean }[],
): Promise<string[]> {
  try {
    const response = await request(`/api/v1/jobs/${encodeURIComponent(jobId)}/environment`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ environment }),
    });

    return z.object({ names: z.array(z.string()) }).parse(await response.json()).names;
  } catch (error) {
    throw error instanceof JobActionsApiError ? error : new JobActionsApiError(null);
  }
}
