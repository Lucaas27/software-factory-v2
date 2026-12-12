import { adminRequest } from "../../../../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ provider: string; owner: string; name: string }> },
): Promise<Response> {
  return adminRequest("listRepositorySecrets", request, await context.params);
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ provider: string; owner: string; name: string }> },
): Promise<Response> {
  return adminRequest("setRepositorySecret", request, await context.params);
}
