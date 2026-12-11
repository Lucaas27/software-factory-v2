import { goalEventRequest } from "../../../../../../server/events/goal-runtime.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return goalEventRequest(request, (await context.params).id);
}
