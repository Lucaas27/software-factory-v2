import { z } from "zod";
import { InvalidJobTransitionError } from "../../jobs/model.ts";
import { RepositoryConflictError } from "../../repositories/model.ts";
import { ScmReadError } from "../../scm/index.ts";
import { ConnectionExistsError, ConnectionNotFoundError } from "../../storage/connections.ts";
import { GoalNotFoundError } from "../../storage/goals.ts";
import {
  ActiveJobAttemptConflictError,
  AgentLockedError,
  DependenciesLockedError,
  DependencyCycleError,
  DependencyNotFoundError,
  JobNotArchivableError,
  JobNotDeletableError,
  JobNotFoundError,
  JobVersionConflictError,
  NoConflictError,
  NoOpenQuestionError,
  RetryLimitError,
  SecretsNotConfiguredError,
} from "../../storage/jobs.ts";
import { LeadItemError, LeadUnavailableError } from "../../storage/lead.ts";
import {
  AppRepositoryAutoReleaseError,
  RepositoryBusyError,
  RepositoryRemovedError,
} from "../../storage/repositories.ts";
import { ProtectionTooShortError, SecretLimitError } from "../../storage/repository-secrets.ts";
import { SettingsVersionConflictError } from "../../storage/settings.ts";
import { TokenKeyMissingError } from "../../storage/tokens.ts";
import { errorResponse, RequestError } from "../http.ts";

/** Turns anything a handler threw into the JSON error the client sees. Unknown errors become a plain 500. */
export function errorFor(
  error: unknown,
  requestId: string,
  isIdempotencyConflict: (error: unknown) => boolean,
): Response {
  if (error instanceof RequestError) {
    return errorResponse(error.status, error.code, error.message, requestId);
  }

  if (error instanceof z.ZodError) {
    return errorResponse(400, "invalid_input", "Invalid request", requestId);
  }

  if (error instanceof TokenKeyMissingError) {
    return errorResponse(409, "secrets_not_configured", "Set FACTORY_SECRET_KEY to store tokens", requestId);
  }

  if (error instanceof JobNotFoundError) {
    return errorResponse(404, "not_found", "Job not found", requestId);
  }

  if (error instanceof JobNotDeletableError) {
    return errorResponse(409, "job_not_deletable", error.message, requestId);
  }

  if (error instanceof ScmReadError) {
    const unavailable =
      error.code === "unauthorized"
        ? [
            502,
            "github_unauthorized",
            "GitHub did not accept the factory's access. Sign out and sign in with GitHub again.",
          ]
        : error.code === "not_found"
          ? [404, "github_not_found", "GitHub could not find the repository, or the token cannot read it"]
          : error.code === "rate_limited"
            ? [429, "github_rate_limited", "GitHub is rate limiting requests; try again later"]
            : [502, "github_unavailable", "GitHub could not be read right now"];

    return errorResponse(unavailable[0] as number, unavailable[1] as string, unavailable[2] as string, requestId);
  }

  if (error instanceof DependencyNotFoundError) {
    return errorResponse(404, "dependency_not_found", error.message, requestId);
  }

  if (error instanceof DependencyCycleError) {
    return errorResponse(409, "dependency_cycle", error.message, requestId);
  }

  if (error instanceof RepositoryBusyError) {
    return errorResponse(409, "repository_busy", error.message, requestId);
  }

  if (error instanceof AppRepositoryAutoReleaseError) {
    return errorResponse(409, "app_auto_release", error.message, requestId);
  }

  if (error instanceof RepositoryRemovedError) {
    return errorResponse(409, "repository_removed", error.message, requestId);
  }

  if (error instanceof NoConflictError) {
    return errorResponse(409, "no_conflict", error.message, requestId);
  }

  if (error instanceof JobNotArchivableError) {
    return errorResponse(409, "not_archivable", error.message, requestId);
  }

  if (error instanceof GoalNotFoundError) {
    return errorResponse(404, "not_found", error.message, requestId);
  }

  if (error instanceof DependenciesLockedError) {
    return errorResponse(409, "dependencies_locked", error.message, requestId);
  }

  if (error instanceof AgentLockedError) {
    return errorResponse(409, "conflict", error.message, requestId);
  }

  if (error instanceof JobVersionConflictError) {
    return errorResponse(409, "conflict", "Job changed; refresh it before trying again", requestId);
  }

  if (error instanceof NoOpenQuestionError) {
    return errorResponse(409, "no_open_question", "The job is not waiting for an answer", requestId);
  }

  if (error instanceof LeadItemError) {
    return errorResponse(409, "lead_item_settled", error.message, requestId);
  }

  if (error instanceof LeadUnavailableError) {
    return errorResponse(409, "lead_unavailable", error.message, requestId);
  }

  if (error instanceof ConnectionExistsError) {
    return errorResponse(409, "connection_exists", error.message, requestId);
  }

  if (error instanceof ConnectionNotFoundError) {
    return errorResponse(404, "not_found", error.message, requestId);
  }

  if (error instanceof ProtectionTooShortError) {
    return errorResponse(400, "protection_too_short", error.message, requestId);
  }

  if (error instanceof SecretLimitError) {
    return errorResponse(409, "secret_limit", error.message, requestId);
  }

  if (error instanceof SecretsNotConfiguredError) {
    return errorResponse(
      409,
      "secrets_not_configured",
      "Set FACTORY_SECRET_KEY on the control plane to store job environment variables",
      requestId,
    );
  }

  if (error instanceof RetryLimitError) {
    return errorResponse(409, "retry_limit", `${error.message}. Retry anyway to run it again.`, requestId);
  }

  if (error instanceof ActiveJobAttemptConflictError) {
    return errorResponse(409, "conflict", "An active worker attempt prevents changing this job", requestId);
  }

  if (error instanceof InvalidJobTransitionError) {
    return errorResponse(409, "conflict", "This job cannot be moved to the requested state", requestId);
  }

  if (
    error instanceof RepositoryConflictError ||
    error instanceof SettingsVersionConflictError ||
    isIdempotencyConflict(error)
  ) {
    return errorResponse(409, "conflict", "Request conflicts with existing data", requestId);
  }

  console.error("Admin API request failed", { requestId });
  return errorResponse(500, "internal_error", "Request failed", requestId);
}
