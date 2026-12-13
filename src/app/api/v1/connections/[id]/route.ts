import { adminRequest } from "../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return adminRequest("removeConnection", request, await context.params);
}

export async function PUT(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return adminRequest("setConnection", request, await context.params);
}
