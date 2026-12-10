import { authUnavailable, getAuthHttp } from "../../../../server/auth/singleton.ts";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ provider: string }> }): Promise<Response> {
  try {
    const { provider } = await context.params;
    return await getAuthHttp().callback(request, provider);
  } catch {
    return authUnavailable();
  }
}
