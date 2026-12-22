import { goalClientRequest } from "../../../../../server/goal-client-runtime.ts";

export const runtime = "nodejs";

export function GET(request: Request): Promise<Response> {
  return goalClientRequest("list", request);
}

export function POST(request: Request): Promise<Response> {
  return goalClientRequest("start", request);
}
