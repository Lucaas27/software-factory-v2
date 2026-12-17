import { adminRequest } from "../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ goalId: string; version: string; file?: string[] }> },
): Promise<Response> {
  const { goalId, version, file } = await context.params;

  return adminRequest("getDesignPage", request, {
    id: goalId,
    version,
    ...(file?.length ? { path: file.join("/") } : {}),
  });
}
