import { randomUUID } from "node:crypto";
import { GoalStore } from "../../storage/goals.ts";
import { readServerAuthConfig } from "../auth/config.ts";
import { getAuthHttp } from "../auth/singleton.ts";
import { errorResponse } from "../http.ts";
import { createGoalStreams } from "./goal-stream.ts";

type Streams = ReturnType<typeof createGoalStreams>;

declare global {
  var factoryGoalStreams: Streams | undefined;
}

export function goalSnapshot(goals: GoalStore, goalId: string): string | null {
  const goal = goals.summary(goalId);

  if (!goal) {
    return null;
  }

  return JSON.stringify({
    goal,
    plan: goals.latestPlan(goalId),
    messages: goals.messages(goalId),
    jobs: goals.jobsOf(goalId),
    issues: goals.issuesOf(goalId),
    children: goals.phasesOf(goalId),
  });
}

function streams(): Streams {
  if (!globalThis.factoryGoalStreams) {
    const { databasePath } = readServerAuthConfig(process.env);
    const goals = new GoalStore(databasePath);
    globalThis.factoryGoalStreams = createGoalStreams({ source: { snapshot: (id) => goalSnapshot(goals, id) } });
  }

  return globalThis.factoryGoalStreams;
}

export async function goalEventRequest(request: Request, goalId: string): Promise<Response> {
  const requestId = randomUUID();

  try {
    const auth = getAuthHttp();

    if (!auth.authenticate(request)) {
      return errorResponse(401, "unauthorized", "Authentication required", requestId);
    }

    return streams().open(request, goalId, () => Boolean(auth.authenticate(request)));
  } catch {
    console.error("Goal event stream unavailable", { requestId });
    return errorResponse(503, "unavailable", "Service unavailable", requestId, true);
  }
}
