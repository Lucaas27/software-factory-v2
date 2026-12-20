import { randomUUID } from "node:crypto";
import type { AuditRecord } from "../../storage/audit.ts";
import { errorResponse, RequestError } from "../http.ts";
import { appHandlers } from "./apps.ts";
import { connectionHandlers } from "./connections.ts";
import { designHandlers } from "./designs.ts";
import { errorFor } from "./errors.ts";
import { goalHandlers } from "./goals.ts";
import { jobHandlers } from "./jobs.ts";
import { leadHandlers } from "./lead.ts";
import { methodFor } from "./methods.ts";
import { referenceHandlers } from "./reference.ts";
import { repositoryHandlers } from "./repositories.ts";
import { settingsHandlers } from "./settings.ts";
import { slackHandlers } from "./slack.ts";
import type { AdminAction, Context, Dependencies, Params } from "./types.ts";

export function createAdminApi(dependencies: Dependencies) {
  const { auth, githubIssues = null, audit, isIdempotencyConflict } = dependencies;

  /** The open issues of a GitHub repository, read with the person's connection. */
  const openIssues = async (repository: { provider: string; owner: string; name: string }) => {
    if (repository.provider !== "github") {
      throw new RequestError(409, "unsupported_provider", "Importing issues works for GitHub repositories only");
    }

    const reader = typeof githubIssues === "function" ? githubIssues() : githubIssues;

    if (!reader) {
      throw new RequestError(
        409,
        "github_not_configured",
        "Sign out and sign in with GitHub again to read GitHub issues",
      );
    }

    return reader.listOpenIssues(repository.owner, repository.name);
  };

  // The timeline must never stop the action it describes.
  const log = (entry: AuditRecord) => {
    try {
      audit?.record(entry);
    } catch (error) {
      console.error("Could not write the audit log", error instanceof Error ? error.message : error);
    }
  };

  const context: Context = { ...dependencies, log, openIssues };
  const handlers = [
    jobHandlers(context),
    goalHandlers(context),
    designHandlers(context),
    leadHandlers(context),
    slackHandlers(context),
    repositoryHandlers(context),
    settingsHandlers(context),
    referenceHandlers(context),
    connectionHandlers(context),
    appHandlers(context),
  ];

  return async function handle(action: AdminAction, request: Request, params: Params = {}): Promise<Response> {
    const requestId = randomUUID();

    try {
      if (!auth.authenticate(request)) {
        // A design link is opened from Slack on a phone: a signed-out owner needs the sign-in page, not JSON.
        if (action === "getDesignPage") {
          return new Response(null, { status: 302, headers: { location: "/", "cache-control": "no-store" } });
        }

        return errorResponse(401, "unauthorized", "Authentication required", requestId);
      }

      const { method, reads } = methodFor(action);

      if (request.method !== method) {
        throw new RequestError(405, "method_not_allowed", `${method} is required`);
      }

      if (!reads && !auth.hasTrustedOrigin(request)) {
        throw new RequestError(403, "forbidden", "Request origin is not allowed");
      }

      for (const handler of handlers) {
        const response = await handler(action, request, params);

        if (response) {
          return response;
        }
      }

      throw new RequestError(404, "not_found", "Unknown action");
    } catch (error) {
      return errorFor(error, requestId, isIdempotencyConflict);
    }
  };
}
