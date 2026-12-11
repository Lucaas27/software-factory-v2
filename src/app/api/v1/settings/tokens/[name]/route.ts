import { adminRequest } from "../../../../../../server/admin/runtime.ts";

export const runtime = "nodejs";

type Context = { params: Promise<{ name: string }> };

export async function PUT(request: Request, context: Context): Promise<Response> {
  return adminRequest("setToken", request, { name: (await context.params).name });
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  return adminRequest("removeToken", request, { name: (await context.params).name });
}
