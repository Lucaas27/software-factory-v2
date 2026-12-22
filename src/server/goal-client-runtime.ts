import { AppReleaseStore } from "../storage/app-releases.ts";
import { AuditStore } from "../storage/audit.ts";
import { GoalStore } from "../storage/goals.ts";
import { JobStore } from "../storage/jobs.ts";
import { RepositoryStore } from "../storage/repositories.ts";
import { SettingsStore } from "../storage/settings.ts";
import { readServerAuthConfig } from "./auth/config.ts";
import { createGoalClient, type GoalClientAction, type GoalClientDeps } from "./goal-client.ts";

let opened: GoalClientDeps | undefined;

// Opened on the first request with the right token.
function stores(): GoalClientDeps {
  if (!opened) {
    const { databasePath } = readServerAuthConfig(process.env);
    const audit = new AuditStore(databasePath);
    opened = {
      goals: new GoalStore(databasePath),
      jobs: new JobStore(databasePath),
      repositories: new RepositoryStore(databasePath),
      settings: new SettingsStore(databasePath),
      apps: new AppReleaseStore(databasePath),
      // The timeline must never stop the action it describes.
      log: (entry) => {
        try {
          audit.record(entry);
        } catch (error) {
          console.error("Could not write the audit log", error instanceof Error ? error.message : error);
        }
      },
    };
  }

  return opened;
}

export function goalClientRequest(action: GoalClientAction, request: Request, id?: string): Promise<Response> {
  return createGoalClient({
    token: process.env.FACTORY_GOAL_TOKEN,
    origin: process.env.FACTORY_PUBLIC_ORIGIN ?? `http://localhost:${process.env.PORT || "3000"}`,
    deps: stores,
  })(action, request, id);
}
