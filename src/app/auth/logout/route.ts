import { authUnavailable, getAuthHttp } from "../../../server/auth/singleton.ts";

export const runtime = "nodejs";

export function POST(request: Request): Response {
  try {
    return getAuthHttp().logout(request);
  } catch {
    return authUnavailable();
  }
}
