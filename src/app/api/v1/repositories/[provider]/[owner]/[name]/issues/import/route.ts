import { adminRequest } from "../../../../../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function POST(
  request: Request,
  context: { params: Promise<{ provider: string; owner: string; name: string }> },
): Promise<Response> {
  return adminRequest("importRepositoryIssues", request, await context.params);
}
