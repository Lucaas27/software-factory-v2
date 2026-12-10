import { randomUUID } from "node:crypto";
import { parseSecretKey } from "../../secrets/crypto.ts";
import { GitHubRepositoryReader } from "../../scm/index.ts";
import { IdempotencyConflictError, JobStore } from "../../storage/jobs.ts";
import { RepositoryStore } from "../../storage/repositories.ts";
import { SettingsStore } from "../../storage/settings.ts";
import { WorkerCredentialStore } from "../../workers/credentials.ts";
import { readServerAuthConfig } from "../auth/config.ts";
import { getAuthHttp } from "../auth/singleton.ts";
import { startClaimMaintenance } from "../claim-maintenance.ts";
import { createAdminApi } from "./api.ts";

type AdminApi = ReturnType<typeof createAdminApi>;
type Action = Parameters<AdminApi>[0];
type Params = Parameters<AdminApi>[2];

declare global {
  var factoryAdminApi: AdminApi | undefined;
}

function githubReader(): GitHubRepositoryReader | null {
  const token = process.env.FACTORY_GITHUB_READ_TOKEN;

  if (!token) {
    return null;
  }

  try {
    return new GitHubRepositoryReader({ token });
  } catch {
    // A malformed token switches importing off. It must not take the whole dashboard API down.
    console.error("FACTORY_GITHUB_READ_TOKEN is not a valid token; importing GitHub issues is off");
    return null;
  }
}

function adminApi(): AdminApi {
  if (globalThis.factoryAdminApi) {
    return globalThis.factoryAdminApi;
  }

  const { databasePath } = readServerAuthConfig(process.env);
  const auth = getAuthHttp();
  const jobs = new JobStore(databasePath, { secretKey: parseSecretKey(process.env.FACTORY_SECRET_KEY) });
  let repositories: RepositoryStore | undefined;
  let workers: WorkerCredentialStore | undefined;
  let settings: SettingsStore | undefined;

  try {
    repositories = new RepositoryStore(databasePath);
    workers = new WorkerCredentialStore(databasePath);
    settings = new SettingsStore(databasePath);
    const api = createAdminApi({
      auth,
      jobs,
      repositories,
      workers,
      settings,
      // Reading issues needs a token that can only read. Without one, importing is switched off.
      githubIssues: githubReader(),
      isIdempotencyConflict: (error) => error instanceof IdempotencyConflictError,
    });
    startClaimMaintenance(databasePath);
    globalThis.factoryAdminApi = api;

    return api;
  } catch (error) {
    settings?.close();
    workers?.close();
    repositories?.close();
    jobs.close();
    throw error;
  }
}

export async function adminRequest(action: Action, request: Request, params?: Params): Promise<Response> {
  try {
    return await adminApi()(action, request, params);
  } catch {
    const requestId = randomUUID();
    console.error("Admin API unavailable", { requestId });

    return Response.json(
      {
        error: {
          code: "unavailable",
          message: "Admin API unavailable",
          requestId,
          retryable: action !== "enrollWorker",
        },
      },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
