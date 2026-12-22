import { goalClientRequest } from "../../../../../../server/goal-client-runtime.ts";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return goalClientRequest("read", request, (await context.params).id);
}
