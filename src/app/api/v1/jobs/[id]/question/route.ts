import { adminRequest } from "../../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return adminRequest("getJobQuestion", request, await context.params);
}

export async function PUT(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return adminRequest("answerJobQuestion", request, await context.params);
}
