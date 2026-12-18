import { z } from "zod";
import { ProviderError } from "../../delivery/provider-error.ts";
import { NEW_PROJECT_ID, newProjectProblem } from "../../goals/new-project.ts";
import {
  type GoalIssue,
  goalPlan,
  maxGoalIssues,
  maxIssueBody,
  ProductApprovalError,
  planProblem,
} from "../../goals/plan.ts";
import { agentChoice } from "../../jobs/model.ts";
import { CommitError } from "../../scm/github-commit.ts";
import { RepositoryCreationError, RepositoryNameTakenError } from "../../scm/github-create.ts";
import { GoalStateError, goalInput } from "../../storage/goals.ts";
import { RequestError, readJson } from "../http.ts";
import { approveProduct } from "../product-approval.ts";
import { assertEnabled, query } from "./request.ts";
import type { AdminAction, Context, Handler, Params } from "./types.ts";

/** Goals and their plans, plus choosing the agent for a job, a goal or its planner. */
export function goalHandlers(context: Context): Handler {
  const { jobs, repositories, settings, goals, projects, designs, lead, appReleases, log, openIssues } = context;

  return async (action: AdminAction, request: Request, params: Params): Promise<Response | undefined> => {
    if (
      action === "listGoals" ||
      action === "getGoal" ||
      action === "createGoal" ||
      action === "listGoalMessages" ||
      action === "sendGoalMessage" ||
      action === "approveGoal" ||
      action === "cancelGoal" ||
      action === "writeGoalPlan" ||
      action === "startGoalPhase"
    ) {
      if (!goals) {
        throw new RequestError(409, "goals_unavailable", "Goals are not available on this server");
      }

      if (action === "listGoals") {
        const search = query(request, ["repositoryId", "archived"]);
        const repositoryFilter = search.get("repositoryId");
        return Response.json(
          {
            goals: goals.list({
              archived: search.get("archived") === "true",
              ...(repositoryFilter === null ? {} : { repositoryId: z.string().uuid().parse(repositoryFilter) }),
            }),
          },
          { headers: { "cache-control": "no-store" } },
        );
      }

      if (action === "getGoal") {
        const id = z.string().uuid().parse(params.id);
        const goal = goals.summary(id);

        if (!goal) {
          throw new RequestError(404, "not_found", "Goal not found");
        }

        return Response.json(goals.detail(id), { headers: { "cache-control": "no-store" } });
      }

      if (action !== "createGoal") {
        const id = z.string().uuid().parse(params.id);
        const goal = goals.summary(id);

        if (!goal) {
          throw new RequestError(404, "not_found", "Goal not found");
        }

        try {
          if (action === "listGoalMessages") {
            const search = query(request, ["after"]);
            const after = search.get("after") ?? "0";

            if (!/^\d{1,16}$/.test(after)) {
              throw new RequestError(400, "invalid_query", "Invalid query");
            }

            return Response.json(
              { messages: goals.messages(id, Number(after)) },
              {
                headers: { "cache-control": "no-store" },
              },
            );
          }

          if (action === "sendGoalMessage") {
            const body = z
              .object({ text: z.string() })
              .strict()
              .parse(await readJson(request, 16_384));
            const result = goals.say(id, body.text);
            return Response.json(result, { status: 201, headers: { "cache-control": "no-store" } });
          }

          if (action === "writeGoalPlan") {
            goals.writePlan(id);
            return Response.json({ goal: goals.summary(id) }, { headers: { "cache-control": "no-store" } });
          }

          if (action === "startGoalPhase") {
            goals.startPhase(id);
            log({
              action: "goal.phase_started",
              summary: `Started planning "${goal.title}"`,
              repositoryId: goal.repositoryId,
            });
            return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
          }

          if (action === "approveGoal") {
            const body = z
              .object({ plan: z.unknown(), held: z.boolean().optional() })
              .strict()
              .parse(await readJson(request, 400_000));
            const checked = goalPlan.safeParse(body.plan);

            if (!checked.success) {
              throw new RequestError(
                400,
                "invalid_plan",
                `The plan can't be approved yet: ${planProblem(checked.error)}`,
              );
            }

            // A product is the owner's to approve, and one path does it for Slack and the dashboard.
            if (checked.data.phases && goal.product) {
              if (!projects || !designs || !lead) {
                throw new RequestError(409, "projects_unavailable", "This server cannot approve products");
              }

              const { goalIds, app } = await approveProduct(
                {
                  goals,
                  designs,
                  repositories,
                  lead,
                  ...(appReleases ? { apps: appReleases } : {}),
                  log,
                  createRepository: projects.create,
                  ...(projects.app ? { app: projects.app } : {}),
                  commit: projects.commit,
                },
                id,
                checked.data,
              );
              return Response.json(
                { jobIds: [], goalIds, goal: goals.summary(id), ...(app ? { app } : {}) },
                { headers: { "cache-control": "no-store" } },
              );
            }

            if (checked.data.phases) {
              const goalIds = goals.approvePhases(id, checked.data);
              log({
                action: "goal.approved",
                summary: `Approved the split of "${goal.title}" into ${goalIds.length} phases`,
                repositoryId: goal.repositoryId,
              });
              return Response.json(
                { jobIds: [], goalIds, goal: goals.summary(id) },
                {
                  headers: { "cache-control": "no-store" },
                },
              );
            }

            let repositoryId = goal.repositoryId;

            if (repositoryId === NEW_PROJECT_ID) {
              goals.assertApprovable(id);
              const missing = newProjectProblem(checked.data);

              if (missing) {
                throw new RequestError(400, "invalid_plan", `The plan can't be approved yet: ${missing}`);
              }

              if (!projects) {
                throw new RequestError(409, "projects_unavailable", "This server cannot create repositories");
              }

              const created = await projects.create(checked.data.repository!);
              const repository = repositories.ensure({ provider: "github", ...created });
              // Saved before the jobs, so a failure after this does not try to create the repository again.
              goals.assignRepository(id, repository.id);
              repositoryId = repository.id;
              log({
                action: "repository.created",
                summary: `Created ${created.owner}/${created.name} on GitHub for "${goal.title}"`,
                repositoryId,
              });
            }

            const replaced: number[] = [];
            const jobIds = goals.approve(id, checked.data, { held: body.held, replaced });
            log({
              action: "goal.approved",
              summary:
                `Approved the plan for "${goal.title}": ${jobIds.length} job${jobIds.length === 1 ? "" : "s"}` +
                (body.held ? ", held" : "") +
                (replaced.length ? `, replacing #${replaced.join(", #")}` : ""),
              repositoryId,
            });
            return Response.json({ jobIds, goal: goals.summary(id) }, { headers: { "cache-control": "no-store" } });
          }

          const cancelled = goals.cancel(id);
          log({
            action: "goal.cancelled",
            summary: `Cancelled the goal "${goal.title}"`,
            repositoryId: goal.repositoryId,
          });
          return Response.json({ goal: goals.summary(cancelled.id) }, { headers: { "cache-control": "no-store" } });
        } catch (error) {
          if (error instanceof GoalStateError) {
            throw new RequestError(409, "goal_state", error.message);
          }

          if (error instanceof RepositoryNameTakenError || error instanceof RepositoryCreationError) {
            throw new RequestError(409, "repository_not_created", error.message);
          }

          if (error instanceof ProductApprovalError) {
            throw new RequestError(409, "product_not_approved", error.message);
          }

          if (error instanceof CommitError || error instanceof ProviderError) {
            throw new RequestError(409, "design_not_committed", error.message);
          }

          throw error;
        }
      }

      const body = (await readJson(request, 64 * 1_024)) as Record<string, unknown> | null;

      if (body && typeof body === "object" && "newProject" in body) {
        const { newProject: _, ...input } = goalInput
          .omit({ repositoryId: true })
          .extend({ newProject: z.literal(true) })
          .parse(body);
        assertEnabled(settings, input.provider);
        input.planner && assertEnabled(settings, input.planner.provider);
        const goal = goals.create({ ...input, repositoryId: NEW_PROJECT_ID });
        log({
          action: "goal.created",
          summary: `Set a goal for a new project: ${goal.title}`,
          jobId: goal.plannerJobId,
        });
        return Response.json(
          { goal: goals.summary(goal.id) },
          { status: 201, headers: { "cache-control": "no-store" } },
        );
      }

      const { issues: numbers, ...input } = goalInput
        .extend({
          issues: z
            .array(z.number().int().positive().safe())
            .min(1)
            .max(maxGoalIssues)
            .refine((values) => new Set(values).size === values.length)
            .optional(),
        })
        .parse(body);
      assertEnabled(settings, input.provider);
      input.planner && assertEnabled(settings, input.planner.provider);
      const repository = repositories.get(input.repositoryId);

      if (!repository) {
        throw new RequestError(404, "not_found", "Repository not found");
      }

      let chosen: GoalIssue[] = [];

      if (numbers) {
        const page = await openIssues(repository);
        const open = new Map(page.issues.map((issue) => [issue.number, issue]));
        const missing = numbers.filter((number) => !open.has(number));

        if (missing.length) {
          throw new RequestError(404, "issue_not_found", `Issue ${missing.join(", ")} is not an open issue`);
        }

        chosen = numbers.map((number) => {
          const { title, url, body } = open.get(number)!;
          return { number, title, url, body: body.slice(0, maxIssueBody) };
        });
      }

      const goal = goals.create(input, Date.now(), chosen);
      log({
        action: "goal.created",
        summary: `Set a goal for ${repository.owner}/${repository.name}: ${goal.title}`,
        jobId: goal.plannerJobId,
        repositoryId: repository.id,
      });
      return Response.json({ goal: goals.summary(goal.id) }, { status: 201, headers: { "cache-control": "no-store" } });
    }

    if (action === "setGoalPlanner" || action === "clearGoalPlanner") {
      const id = z.string().uuid().parse(params.id);
      const choice = action === "setGoalPlanner" ? agentChoice.parse(await readJson(request, 1_024)) : null;

      if (choice) {
        assertEnabled(settings, choice.provider);
      }

      const goal = goals?.get(id);

      if (!goals || !goal) {
        throw new RequestError(404, "not_found", "Goal not found");
      }

      try {
        goals.setPlanner(id, choice);
      } catch (error) {
        if (error instanceof GoalStateError) {
          throw new RequestError(409, "goal_state", error.message);
        }

        throw error;
      }

      log({
        action: "goal.planner_changed",
        summary: choice
          ? `Changed the planner to ${choice.provider}${choice.model ? `, ${choice.model}` : ""} for the goal "${goal.title}"`
          : `The planner of the goal "${goal.title}" now follows the goal's agent`,
        repositoryId: goal.repositoryId,
      });
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    if (action === "setJobAgent" || action === "setGoalAgent") {
      const id = z.string().uuid().parse(params.id);
      const choice = agentChoice.parse(await readJson(request, 1_024));
      assertEnabled(settings, choice.provider);
      const named = `${choice.provider}${choice.model ? `, ${choice.model}` : ""}`;

      if (action === "setJobAgent") {
        const job = jobs.get(id);

        if (!job) {
          throw new RequestError(404, "not_found", "Job not found");
        }

        jobs.setAgent(id, choice);
        log({
          action: "job.agent_changed",
          summary: `Changed the agent to ${named}: ${job.title}`,
          jobId: id,
          repositoryId: job.repositoryId,
        });
      } else {
        const goal = goals?.get(id);

        if (!goals || !goal) {
          throw new RequestError(404, "not_found", "Goal not found");
        }

        try {
          goals.setAgent(id, choice);
        } catch (error) {
          if (error instanceof GoalStateError) {
            throw new RequestError(409, "goal_state", error.message);
          }

          throw error;
        }

        log({
          action: "goal.agent_changed",
          summary: `Changed the agent to ${named} for the goal "${goal.title}"`,
          repositoryId: goal.repositoryId,
        });
      }

      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    return undefined;
  };
}
