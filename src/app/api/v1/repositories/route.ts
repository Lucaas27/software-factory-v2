import { adminRequest } from "../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export function GET(request: Request): Promise<Response> {
  return adminRequest("listRepositories", request);
}
