import { adminRequest } from "../../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function PUT(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return adminRequest("setGoalPlanner", request, await context.params);
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return adminRequest("clearGoalPlanner", request, await context.params);
}
