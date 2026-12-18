import { adminRequest } from "../../../../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ provider: string; owner: string; name: string }> },
): Promise<Response> {
  return adminRequest("getRepositoryChecklist", request, await context.params);
}
