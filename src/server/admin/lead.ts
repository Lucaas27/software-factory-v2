import { z } from "zod";
import { RequestError, readJson } from "../http.ts";
import { query } from "./request.ts";
import type { AdminAction, Context, Handler, Params } from "./types.ts";

/** The lead agent: what it asks the owner, and the switch that pauses it. */
export function leadHandlers(context: Context): Handler {
  const { lead, goals, log } = context;

  return async (action: AdminAction, request: Request, params: Params): Promise<Response | undefined> => {
    if (
      action !== "getLead" &&
      action !== "setLead" &&
      action !== "allowLeadItem" &&
      action !== "replyToLeadItem" &&
      action !== "handOverGoal" &&
      action !== "listLeadDecisions"
    ) {
      return undefined;
    }

    if (!lead) {
      throw new RequestError(409, "lead_unavailable", "The lead agent is not available on this server");
    }

    const overview = () =>
      Response.json(
        { settings: lead.settings(), runsLeftToday: lead.runsLeftToday(), items: lead.waiting() },
        { headers: { "cache-control": "no-store" } },
      );

    if (action === "getLead") {
      return overview();
    }

    if (action === "listLeadDecisions") {
      const search = query(request, ["jobId", "goalId"]);
      const subject = z
        .union([z.object({ jobId: z.string().uuid() }).strict(), z.object({ goalId: z.string().uuid() }).strict()])
        .parse(Object.fromEntries(search));

      return Response.json({ decisions: lead.decisions(subject) }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "setLead") {
      const before = lead.settings();
      const after = lead.setSettings(
        z
          .object({ paused: z.boolean().optional(), runsPerDay: z.number().int().min(1).max(1_000).optional() })
          .strict()
          .parse(await readJson(request, 1_024)),
      );

      if (after.paused !== before.paused) {
        // At once, not on the next round: a merge could start in between.
        lead.standDown();
        log({ action: "lead.paused", summary: `${after.paused ? "Paused" : "Resumed"} the lead agent` });
      }

      if (after.runsPerDay !== before.runsPerDay) {
        log({ action: "lead.limit", summary: `Set the lead agent's runs per day to ${after.runsPerDay}` });
      }

      return overview();
    }

    const id = z.string().uuid().parse(params.id);

    if (action === "handOverGoal") {
      const goal = goals?.summary(id);

      if (!goal) {
        throw new RequestError(404, "not_found", "Goal not found");
      }

      lead.handOver(id);
      log({
        action: "lead.handed_over",
        summary: `Let the lead agent decide on the plan of "${goal.title}"`,
        repositoryId: goal.repositoryId,
      });

      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    const item = lead.waiting().find((open) => open.id === id);

    if (!item && !lead.item(id)) {
      throw new RequestError(404, "not_found", "This question does not exist");
    }

    if (action === "allowLeadItem") {
      lead.allow(id);
    } else {
      const { text } = z
        .object({ text: z.string().trim().min(1).max(4_000) })
        .strict()
        .parse(await readJson(request, 16_384));
      lead.reply(id, text);
    }

    log({
      action: action === "allowLeadItem" ? "lead.allowed" : "lead.replied",
      summary: `${action === "allowLeadItem" ? "Allowed what the lead agent asked about" : "Replied to the lead agent about"}: ${item!.title}`,
      repositoryId: item!.repositoryId,
      ...("jobId" in item!.subject ? { jobId: item!.subject.jobId } : {}),
    });

    return overview();
  };
}
