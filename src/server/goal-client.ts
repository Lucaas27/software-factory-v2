import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { AppReleaseStore } from "../storage/app-releases.ts";
import { GoalStateError, type GoalStore, type GoalSummary } from "../storage/goals.ts";
import type { JobStore } from "../storage/jobs.ts";
import type { RepositoryStore } from "../storage/repositories.ts";
import { errorResponse, RequestError, readJson } from "./http.ts";
import { type StartProductDeps, startProduct } from "./start-product.ts";

/** Shorter than this, a token could be guessed, so the addresses stay switched off. */
export const minimumGoalTokenLength = 32;
const maxBodyBytes = 96 * 1024;

export type GoalClientDeps = StartProductDeps & {
  goals: Pick<GoalStore, "create" | "detail" | "jobsOf" | "list" | "say">;
  jobs: Pick<JobStore, "answer" | "awaitsAnswer" | "deliveries" | "question">;
  repositories: Pick<RepositoryStore, "get" | "list">;
  apps: Pick<AppReleaseStore, "stagingLinks">;
};

const startInput = z
  .object({
    // "new", or a repository the factory has, as name or owner/name.
    product: z.string().trim().min(1).max(200),
    description: z.string().trim().min(1).max(20_000),
  })
  .strict();
const replyInput = z.object({ text: z.string().trim().min(1).max(4_000) }).strict();

export type GoalClientAction = "start" | "list" | "read" | "reply";

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * /api/v1/client/goals: what a command on the owner's machine may do with its own token. It starts goals, reads them
 * and replies to the planner. It has no way to approve, merge or release: those stay with the signed-in owner and
 * Slack, and this token is not accepted anywhere else.
 */
export function createGoalClient({
  token,
  origin,
  deps,
}: {
  token: string | undefined;
  origin: string;
  deps: () => GoalClientDeps;
}) {
  const key = token && token.length >= minimumGoalTokenLength ? digest(token) : null;
  const goalLink = (id: string) => `${origin}/goals/${encodeURIComponent(id)}`;

  return async function handle(action: GoalClientAction, request: Request, id = ""): Promise<Response> {
    const requestId = randomUUID();

    try {
      if (!key) {
        throw new RequestError(404, "not_found", "Not found");
      }

      const given = /^Bearer (\S{1,512})$/.exec(request.headers.get("authorization") ?? "")?.[1];

      if (!given || !timingSafeEqual(key, digest(given))) {
        throw new RequestError(401, "unauthorized", "The goal token is missing or wrong");
      }

      const answer = await run(action, request, id);

      return Response.json(answer, {
        status: action === "start" || action === "reply" ? 201 : 200,
        headers: { "cache-control": "no-store" },
      });
    } catch (error) {
      if (error instanceof RequestError) {
        return errorResponse(error.status, error.code, error.message, requestId);
      }
      if (error instanceof z.ZodError) {
        const [issue] = error.issues;
        return errorResponse(400, "invalid_input", `${issue.path.join(".") || "body"}: ${issue.message}`, requestId);
      }
      if (error instanceof GoalStateError) {
        return errorResponse(409, "goal_state", error.message, requestId);
      }

      console.error("Goal client request failed", { requestId });
      return errorResponse(500, "internal_error", "The factory could not do that", requestId);
    }
  };

  async function run(action: GoalClientAction, request: Request, id: string): Promise<unknown> {
    const stores = deps();

    if (action === "start") {
      const { product, description } = startInput.parse(await readJson(request, maxBodyBytes));
      const started = startProduct(stores, { name: product, description, from: "the command line" });

      if ("problem" in started) {
        throw new RequestError(409, "not_started", started.problem);
      }

      return { id: started.goal.id, title: started.goal.title, links: { goal: goalLink(started.goal.id) } };
    }

    if (action === "list") {
      return {
        goals: stores.goals.list().map((goal) => ({
          id: goal.id,
          title: goal.title,
          progress: goal.progress,
          repository: repositoryName(stores, goal),
          links: { goal: goalLink(goal.id) },
        })),
      };
    }

    const goalId = z.string().uuid().safeParse(id);
    const detail = goalId.success ? stores.goals.detail(goalId.data) : null;

    if (!detail) {
      throw new RequestError(404, "not_found", "Goal not found");
    }

    const { goal, plan, messages, children } = detail;
    const planner = goal.plannerJobId;
    const question = planner && stores.jobs.awaitsAnswer(planner) ? stores.jobs.question(planner) : null;

    if (action === "reply") {
      const { text } = replyInput.parse(await readJson(request, maxBodyBytes));

      // Only goals the owner approves as a brief. Other plans may be the lead agent's to approve.
      if (!goal.product || goal.state !== "draft") {
        throw new RequestError(409, "goal_state", "Only a product goal that is not approved yet takes replies here");
      }
      if (question?.secrets.length) {
        throw new RequestError(
          409,
          "secret_wanted",
          `Secret values are only given in the dashboard: ${goalLink(goal.id)}`,
        );
      }

      if (planner && question) {
        stores.jobs.answer(planner, text);
      } else {
        stores.goals.say(goal.id, text);
      }

      return { id: goal.id, answered: Boolean(question), links: { goal: goalLink(goal.id) } };
    }

    const version = goal.state === "draft" ? (plan?.designVersion ?? null) : null;
    const staging = stores.apps.stagingLinks(goal.repositoryId);
    const jobsOf = (of: string) =>
      stores.goals.jobsOf(of).map((job) => ({
        number: job.number,
        title: job.title,
        state: job.state,
        pullRequest: stores.jobs.deliveries(job.id).find((one) => one.pullRequestUrl)?.pullRequestUrl ?? null,
      }));

    return {
      id: goal.id,
      title: goal.title,
      state: goal.state,
      progress: goal.progress,
      repository: repositoryName(stores, goal),
      question: question && { text: question.question, secrets: question.secrets },
      plannerSays: messages.findLast((message) => message.author === "planner")?.text ?? null,
      plan: plan && {
        brief: plan.plan.brief ?? plan.plan.summary,
        steps: (plan.plan.phases ?? plan.plan.jobs).map(({ title, description }) => ({ title, description })),
      },
      goals: children.map((child) => ({
        id: child.id,
        title: child.title,
        progress: child.progress,
        link: goalLink(child.id),
        jobs: jobsOf(child.id),
      })),
      jobs: jobsOf(goal.id),
      links: {
        goal: goalLink(goal.id),
        ...(version === null
          ? {}
          : { design: `${origin}/design/${encodeURIComponent(goal.id)}/v${version}/index.html` }),
        ...(staging.web ? { stagingWeb: staging.web } : {}),
        ...(staging.phone ? { stagingPhone: staging.phone } : {}),
      },
    };
  }
}

function repositoryName(stores: GoalClientDeps, goal: GoalSummary): string | null {
  const repository = stores.repositories.get(goal.repositoryId);

  return repository && !goal.newProject ? `${repository.owner}/${repository.name}` : null;
}
