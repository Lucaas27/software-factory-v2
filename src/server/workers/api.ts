import { randomUUID } from "node:crypto";
import { z } from "zod";
import { deliveryReport } from "../../delivery/report.ts";
import { maxReply } from "../../goals/new-project.ts";
import { InvalidJobTransitionError } from "../../jobs/model.ts";
import { progressNotes } from "../../progress/notes.ts";
import { InvalidProofError, proofName } from "../../proofs/model.ts";
import {
  ClaimRequestConflictError,
  type ClaimStore,
  LeaseLostError,
  ProofLimitError,
  requestedProvidersSchema,
  WorkerCapabilityMismatchError,
} from "../../storage/claims.ts";
import { agentLimits } from "../../usage/limits.ts";
import { usageInput } from "../../usage/model.ts";
import {
  EnrollmentRejectedError,
  WorkerAuthenticationError,
  type WorkerCredentialStore,
} from "../../workers/credentials.ts";
import { errorResponse, RequestError, readJson } from "../http.ts";

type WorkerAction = "enroll" | "claim" | "heartbeat" | "report" | "proof" | "usage" | "limits";
type Dependencies = {
  claims: ClaimStore;
  workers: WorkerCredentialStore;
  now?: () => number;
};

const requestIdSchema = z
  .object({
    requestId: z.string().uuid(),
    providers: requestedProvidersSchema.optional(),
  })
  .strict();
const enrollmentSchema = z.object({ token: z.string().max(128) }).strict();
const leaseSchema = z
  .object({
    attemptId: z.string().uuid(),
    generation: z.number().int().min(1),
  })
  .strict();
const notesSchema = z
  .object({
    worker: progressNotes.optional(),
    agent: progressNotes.optional(),
  })
  .strict();
const heartbeatSchema = leaseSchema.extend({ notes: notesSchema.optional() }).strict();
const reportSchema = leaseSchema
  .extend({
    notes: notesSchema.optional(),
    question: z.string().trim().min(1).max(2_000).optional(),
    review: z.string().trim().min(1).max(4_000).optional(),
    plan: z.unknown().optional(),
    decisions: z.unknown().optional(),
    // A planner's answer while a new project is still being talked through.
    reply: z.string().trim().min(1).max(maxReply).optional(),
    state: z.enum(["working", "waiting", "verifying", "ready", "failed"]),
    delivery: deliveryReport.optional(),
  })
  .strict();
const proofSchema = leaseSchema
  .extend({
    name: proofName,
    kind: z.enum(["image", "text"]),
    data: z
      .string()
      .max(1_450_000)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();
const usageSchema = leaseSchema.extend(usageInput.shape).strict();
const limitsSchema = leaseSchema.extend({ limits: agentLimits }).strict();
const MAX_PROOF_BODY_BYTES = 1_500_000;
const MAX_BODY_BYTES = 8_192;
const MAX_PROGRESS_BODY_BYTES = 16_384;
// A planner's report carries its whole plan.
const MAX_REPORT_BODY_BYTES = 400_000;
const ENROLLMENT_WINDOW_MS = 15 * 60 * 1_000;
const ENROLLMENT_LIMIT = 10;

function bearer(request: Request): string {
  const authorization = request.headers.get("authorization");
  const match = authorization?.match(/^Bearer (worker_[A-Za-z0-9_-]{43})$/);

  if (!match) {
    throw new WorkerAuthenticationError();
  }

  return match[1];
}

export function createWorkerApi({ claims, workers, now = Date.now }: Dependencies) {
  let enrollmentWindowEnd = 0;
  let enrollmentAttempts = 0;

  return async function handle(action: WorkerAction, request: Request): Promise<Response> {
    const requestId = randomUUID();

    try {
      if (request.method !== "POST") {
        throw new RequestError(405, "method_not_allowed", "POST is required");
      }

      if (action === "enroll") {
        const time = now();

        if (time >= enrollmentWindowEnd) {
          enrollmentWindowEnd = time + ENROLLMENT_WINDOW_MS;
          enrollmentAttempts = 0;
        }

        if (enrollmentAttempts >= ENROLLMENT_LIMIT) {
          const response = errorResponse(429, "rate_limited", "Too many enrollment attempts", requestId, true);
          response.headers.set("retry-after", String(Math.ceil((enrollmentWindowEnd - time) / 1_000)));
          return response;
        }

        enrollmentAttempts++;
        const input = enrollmentSchema.parse(await readJson(request, MAX_BODY_BYTES));
        return Response.json(workers.redeemEnrollment(input.token), {
          headers: { "cache-control": "no-store" },
        });
      }

      const credential = bearer(request);
      const body = await readJson(
        request,
        action === "proof"
          ? MAX_PROOF_BODY_BYTES
          : action === "report"
            ? MAX_REPORT_BODY_BYTES
            : action === "heartbeat"
              ? MAX_PROGRESS_BODY_BYTES
              : MAX_BODY_BYTES,
      );

      if (action === "claim") {
        const input = requestIdSchema.parse(body);
        const lease = claims.claimForCredential(credential, input.requestId, input.providers);
        return Response.json(
          { lease, serverNow: now() },
          {
            headers: { "cache-control": "no-store" },
          },
        );
      }

      if (action === "heartbeat") {
        const { notes, ...input } = heartbeatSchema.parse(body);
        const expiresAt = claims.heartbeatForCredential(credential, input, notes);
        const answer = claims.answerForCredential(credential, input);
        return Response.json(
          { expiresAt, answer, serverNow: now() },
          {
            headers: { "cache-control": "no-store" },
          },
        );
      }

      if (action === "usage") {
        const { attemptId, generation, ...usage } = usageSchema.parse(body);
        claims.addUsageForCredential(credential, { attemptId, generation }, usage);
        return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
      }

      if (action === "limits") {
        const { limits, ...lease } = limitsSchema.parse(body);
        claims.reportLimitsForCredential(credential, lease, limits);
        return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
      }

      if (action === "proof") {
        const { name, kind, data, ...lease } = proofSchema.parse(body);
        const id = claims.addProofForCredential(credential, lease, { name, kind, bytes: Buffer.from(data, "base64") });
        return Response.json({ id }, { headers: { "cache-control": "no-store" } });
      }

      const input = reportSchema.parse(body);
      const { state, delivery, notes, question, review, plan, decisions, reply, ...lease } = input;

      const job = claims.reportForCredential(
        credential,
        lease,
        state,
        delivery,
        notes,
        question,
        review,
        plan,
        decisions,
        reply,
      );
      return Response.json(
        { job },
        {
          headers: { "cache-control": "no-store" },
        },
      );
    } catch (error) {
      if (error instanceof RequestError) {
        return errorResponse(error.status, error.code, error.message, requestId);
      }

      if (error instanceof InvalidProofError) {
        return errorResponse(400, "invalid_proof", error.message, requestId);
      }

      if (error instanceof ProofLimitError) {
        return errorResponse(409, "proof_limit", error.message, requestId);
      }

      if (error instanceof z.ZodError) {
        return errorResponse(400, "invalid_input", "Invalid request", requestId);
      }

      if (error instanceof WorkerAuthenticationError || error instanceof EnrollmentRejectedError) {
        return errorResponse(401, "unauthorized", "Worker authentication failed", requestId);
      }

      if (error instanceof WorkerCapabilityMismatchError) {
        return errorResponse(403, "forbidden", "Requested provider is not enrolled for this worker", requestId);
      }

      if (error instanceof ClaimRequestConflictError) {
        return errorResponse(409, "claim_conflict", "Claim request conflicts with an earlier request", requestId);
      }

      if (error instanceof LeaseLostError || error instanceof InvalidJobTransitionError) {
        return errorResponse(409, "lease_conflict", "Lease or state is no longer valid", requestId);
      }

      console.error("Worker API request failed", { requestId });
      return errorResponse(
        500,
        "internal_error",
        "Request failed",
        requestId,
        action === "claim" || action === "heartbeat",
      );
    }
  };
}
