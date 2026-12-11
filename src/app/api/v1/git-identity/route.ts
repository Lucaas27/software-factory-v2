import { adminRequest } from "../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

export function GET(request: Request): Promise<Response> {
  return adminRequest("getGitIdentity", request);
}

export function PUT(request: Request): Promise<Response> {
  return adminRequest("setGitIdentity", request);
}

export function DELETE(request: Request): Promise<Response> {
  return adminRequest("clearGitIdentity", request);
}
