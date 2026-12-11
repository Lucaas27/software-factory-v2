import { z } from "zod";
import { enrollmentInput } from "../../workers/credentials.ts";
import { readJson } from "../http.ts";
import { limitFrom, query } from "./request.ts";
import type { AdminAction, Context, Handler, Params } from "./types.ts";

/** Workers: listing, enrolling and revoking them. */
export function workerHandlers(context: Context): Handler {
  const { workers, log } = context;

  return async (action: AdminAction, request: Request, params: Params): Promise<Response | undefined> => {
    if (action === "listWorkers") {
      const search = query(request, ["limit", "cursor"]);
      const cursor = search.get("cursor");
      const page = workers.listPage({
        limit: limitFrom(search),
        ...(cursor !== null ? { cursor: z.string().uuid().parse(cursor) } : {}),
      });
      return Response.json(page, { headers: { "cache-control": "no-store" } });
    }

    if (action === "enrollWorker") {
      const input = enrollmentInput.parse(await readJson(request, 8_192));
      const enrollment = workers.issueEnrollment(input);
      log({ action: "worker.enrollment", summary: `Created a sign-up code for worker "${input.name}"` });
      return Response.json(enrollment, {
        status: 201,
        headers: { "cache-control": "no-store" },
      });
    }

    if (action === "revokeWorker") {
      workers.revoke(z.string().uuid().parse(params.id));
      log({ action: "worker.revoked", summary: "Revoked a worker" });
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    return undefined;
  };
}
