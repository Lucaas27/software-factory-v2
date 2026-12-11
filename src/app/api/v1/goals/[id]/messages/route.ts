import { adminRequest } from "../../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return adminRequest("listGoalMessages", request, await context.params);
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return adminRequest("sendGoalMessage", request, await context.params);
}
