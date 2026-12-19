import { dirname, isAbsolute } from "node:path";
import { createDeployHook } from "../../../../server/deploy-hook.ts";

export const runtime = "nodejs";

// No sign-in: CI calls this. It needs Cloudflare Access's service token to get here at all, and then a body signed with
// FACTORY_DEPLOY_SECRET. Without that secret the address answers 404.
function hook() {
  const path = process.env.FACTORY_DATABASE_PATH;
  const dataDir = path && isAbsolute(path) ? dirname(path) : null;

  return createDeployHook({ secret: dataDir ? process.env.FACTORY_DEPLOY_SECRET : undefined, dataDir: dataDir ?? "" });
}

export function POST(request: Request): Promise<Response> {
  return hook()(request);
}
