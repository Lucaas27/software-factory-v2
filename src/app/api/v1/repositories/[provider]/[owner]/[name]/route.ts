import { adminRequest } from "../../../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function PUT(
  request: Request,
  context: { params: Promise<{ provider: string; owner: string; name: string }> },
): Promise<Response> {
  return adminRequest("putRepository", request, await context.params);
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ provider: string; owner: string; name: string }> },
): Promise<Response> {
  return adminRequest("removeRepository", request, await context.params);
}
