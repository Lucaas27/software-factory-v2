import { adminRequest } from "../../../../../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ provider: string; owner: string; name: string; secret: string }> },
): Promise<Response> {
  return adminRequest("removeRepositorySecret", request, await context.params);
}
