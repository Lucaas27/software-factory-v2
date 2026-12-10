import { workerRequest } from "../../../../../server/workers/runtime.ts";

export const runtime = "nodejs";

export function POST(request: Request): Promise<Response> {
  return workerRequest("heartbeat", request);
}
