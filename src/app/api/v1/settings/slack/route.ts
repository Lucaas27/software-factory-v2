import { adminRequest } from "../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  return adminRequest("getSlack", request);
}

export async function PUT(request: Request): Promise<Response> {
  return adminRequest("setSlack", request);
}
