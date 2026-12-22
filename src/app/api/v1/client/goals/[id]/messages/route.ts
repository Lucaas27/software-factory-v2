import { goalClientRequest } from "../../../../../../../server/goal-client-runtime.ts";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return goalClientRequest("reply", request, (await context.params).id);
}
