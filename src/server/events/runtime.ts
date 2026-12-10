import { randomUUID } from "node:crypto";
import { JobStore } from "../../storage/jobs.ts";
import { readServerAuthConfig } from "../auth/config.ts";
import { getAuthHttp } from "../auth/singleton.ts";
import { errorResponse } from "../http.ts";
import { createJobEventStreams } from "./job-stream.ts";

type Streams = ReturnType<typeof createJobEventStreams>;

declare global {
  var factoryJobStreams: Streams | undefined;
}

function streams(): Streams {
  if (!globalThis.factoryJobStreams) {
    const { databasePath } = readServerAuthConfig(process.env);
    globalThis.factoryJobStreams = createJobEventStreams({ jobs: new JobStore(databasePath) });
  }

  return globalThis.factoryJobStreams;
}

export async function jobEventRequest(request: Request, jobId: string): Promise<Response> {
  const requestId = randomUUID();

  try {
    const auth = getAuthHttp();

    if (!auth.authenticate(request)) {
      return errorResponse(401, "unauthorized", "Authentication required", requestId);
    }

    return await streams().open({
      request,
      jobId,
      revalidate: () => Boolean(auth.authenticate(request)),
    });
  } catch {
    console.error("Job event stream unavailable", { requestId });
    return errorResponse(503, "unavailable", "Service unavailable", requestId, true);
  }
}
