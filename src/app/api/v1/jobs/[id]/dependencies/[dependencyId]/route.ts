import { adminRequest } from "../../../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string; dependencyId: string }> },
): Promise<Response> {
  return adminRequest("dropJobDependency", request, await context.params);
}
