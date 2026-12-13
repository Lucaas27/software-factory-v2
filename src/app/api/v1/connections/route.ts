import { adminRequest } from "../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  return adminRequest("listConnections", request);
}

export async function POST(request: Request): Promise<Response> {
  return adminRequest("addConnection", request);
}
