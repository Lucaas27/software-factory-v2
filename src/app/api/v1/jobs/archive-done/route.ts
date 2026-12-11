import { adminRequest } from "../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return adminRequest("archiveDoneJobs", request);
}
