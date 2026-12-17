import { z } from "zod";
import { RequestError, readJson } from "../http.ts";
import type { AdminAction, Context, Handler } from "./types.ts";

/** The Slack chat: whose messages the factory obeys, and whether the connection works. The tokens are ordinary tokens. */
export function slackHandlers(context: Context): Handler {
  const { slack, log } = context;

  return async (action: AdminAction, request: Request): Promise<Response | undefined> => {
    if (action !== "getSlack" && action !== "setSlack" && action !== "testSlack") {
      return undefined;
    }

    if (!slack) {
      throw new RequestError(409, "slack_unavailable", "The Slack chat is not available on this server");
    }

    const headers = { "cache-control": "no-store" };

    if (action === "testSlack") {
      return Response.json({ problem: await slack.test() }, { headers });
    }

    if (action === "setSlack") {
      const { owner } = z
        .object({
          owner: z
            .string()
            .trim()
            .regex(/^[UW][A-Z0-9]{6,20}$/, "A member ID starts with U and has only capital letters and numbers")
            .nullable(),
        })
        .strict()
        .parse(await readJson(request, 1_024));
      slack.setOwner(owner);
      log({
        action: "slack.owner",
        summary: owner ? "Set who the factory talks to in Slack" : "Cleared who the factory talks to in Slack",
      });
    }

    return Response.json({ owner: slack.owner(), problem: slack.problem() }, { headers });
  };
}
