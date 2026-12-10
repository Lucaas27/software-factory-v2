import { adminRequest } from "../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export function POST(request: Request): Promise<Response> {
  return adminRequest("enrollWorker", request);
}
