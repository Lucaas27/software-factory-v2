import { adminRequest } from "../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return adminRequest("getGoal", request, await context.params);
}
