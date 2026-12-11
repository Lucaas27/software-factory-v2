import { adminRequest } from "../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  return adminRequest("listDecisions", request);
}

export async function POST(request: Request): Promise<Response> {
  return adminRequest("createDecision", request);
}
