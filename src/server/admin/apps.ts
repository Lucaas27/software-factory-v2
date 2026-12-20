import type { AdminAction, Context, Handler } from "./types.ts";

/** The Apps page: every app, where it lives and what the factory knows about it. */
export function appHandlers(context: Context): Handler {
  const { apps } = context;

  return async (action: AdminAction): Promise<Response | undefined> => {
    if (action !== "listApps") {
      return undefined;
    }

    const found = apps
      ? await apps.overview()
      : { apps: [], cloudflare: { account: null, subdomain: null, problem: null } };

    return Response.json(found, { headers: { "cache-control": "no-store" } });
  };
}
