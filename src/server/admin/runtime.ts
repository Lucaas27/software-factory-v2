import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { AgentSignIns } from "../../agents/sign-in.ts";
import { factoryCommit } from "../../build-info.ts";
import { readBuiltInPlaybooks } from "../../playbook/files.ts";
import { appChecklist } from "../../releases/app-checklist.ts";
import { appConfigPath, configBundleId } from "../../releases/bundle-id.ts";
import { cloudflareRead } from "../../releases/cloudflare-read.ts";
import { githubReleases } from "../../releases/github.ts";
import { GitHubRepositoryReader } from "../../scm/index.ts";
import { parseSecretKey } from "../../secrets/crypto.ts";
import { postMessage, SlackApiError, socketUrl } from "../../slack/client.ts";
import { sourceBrowser } from "../../source/browse.ts";
import { AgentModelStore } from "../../storage/agent-models.ts";
import { AppProductionStore } from "../../storage/app-production.ts";
import { AppReleaseStore } from "../../storage/app-releases.ts";
import { AuditStore } from "../../storage/audit.ts";
import { ConnectionStore } from "../../storage/connections.ts";
import { DecisionStore } from "../../storage/decisions.ts";
import { DesignStore } from "../../storage/designs.ts";
import { FactoryProcessStore } from "../../storage/factory-processes.ts";
import { GoalStore } from "../../storage/goals.ts";
import { IdempotencyConflictError, JobStore } from "../../storage/jobs.ts";
import { LeadStore } from "../../storage/lead.ts";
import { LimitStore } from "../../storage/limits.ts";
import { StorageMaintenance } from "../../storage/maintenance.ts";
import { ProductionWatchStore } from "../../storage/production-watch.ts";
import { ReleaseStore } from "../../storage/releases.ts";
import { RepositoryStore } from "../../storage/repositories.ts";
import { RepositorySecretStore } from "../../storage/repository-secrets.ts";
import { SettingsStore } from "../../storage/settings.ts";
import { SignInStore } from "../../storage/sign-ins.ts";
import { SlackStore } from "../../storage/slack.ts";
import { StoreSubmissionStore } from "../../storage/store-submissions.ts";
import { TokenStore } from "../../storage/tokens.ts";
import { WorkerCredentialStore } from "../../workers/credentials.ts";
import { appOverview } from "../app-overview.ts";
import { readServerAuthConfig } from "../auth/config.ts";
import { getAuthHttp } from "../auth/singleton.ts";
import { startClaimMaintenance } from "../claim-maintenance.ts";
import { factoryInfo } from "../factory-info.ts";
import { copySharedSecretsToApps, githubApp, githubProjects } from "../product-approval.ts";
import { githubChecklist, watchingChecklist } from "../production-actions.ts";
import { reachChecker } from "../reach.ts";
import { createAdminApi } from "./api.ts";

type AdminApi = ReturnType<typeof createAdminApi>;
type Action = Parameters<AdminApi>[0];
type Params = Parameters<AdminApi>[2];

declare global {
  var factoryAdminApi: AdminApi | undefined;
}

// Built for each request, so a token added in Settings works straight away. The environment's token wins.
function githubReader(tokens: TokenStore): GitHubRepositoryReader | null {
  const token = tokens.read("github_read");

  if (!token) {
    return null;
  }

  try {
    return new GitHubRepositoryReader({ token });
  } catch {
    // A malformed token switches importing off. It must not take the whole dashboard API down.
    console.error("The GitHub read token is not valid; importing GitHub issues is off");
    return null;
  }
}

function adminApi(): AdminApi {
  if (globalThis.factoryAdminApi) {
    return globalThis.factoryAdminApi;
  }

  const { databasePath } = readServerAuthConfig(process.env);
  const auth = getAuthHttp();
  const secretKey = parseSecretKey(process.env.FACTORY_SECRET_KEY);
  const jobs = new JobStore(databasePath, { secretKey });
  let repositories: RepositoryStore | undefined;
  let workers: WorkerCredentialStore | undefined;
  let settings: SettingsStore | undefined;
  let tokens: TokenStore | undefined;
  let audit: AuditStore | undefined;
  let goals: GoalStore | undefined;
  let decisions: DecisionStore | undefined;
  let releases: ReleaseStore | undefined;

  try {
    repositories = new RepositoryStore(databasePath);
    workers = new WorkerCredentialStore(databasePath);
    settings = new SettingsStore(databasePath);
    const storedTokens = new TokenStore(databasePath, { secretKey });
    tokens = storedTokens;
    audit = new AuditStore(databasePath);
    goals = new GoalStore(databasePath);
    decisions = new DecisionStore(databasePath);
    releases = new ReleaseStore(databasePath);
    const api = createAdminApi({
      auth,
      jobs,
      repositories,
      repositorySecrets: new RepositorySecretStore(databasePath, { secretKey }),
      workers,
      settings,
      connections: new ConnectionStore(databasePath, { secretKey }),
      signIns: new SignInStore(databasePath, { secretKey }),
      ...(process.env.FACTORY_PUBLIC_ORIGIN ? { publicOrigin: process.env.FACTORY_PUBLIC_ORIGIN } : {}),
      connectionsAllowed: !process.env.FACTORY_LOCAL_MODE && Boolean(process.env.FACTORY_AGENT_USER),
      // Reading issues needs a token that can only read. Without one, importing is switched off.
      githubIssues: () => githubReader(storedTokens),
      tokens: storedTokens,
      // Jobs run on this machine, in the folders under the Source page's directory.
      ...(process.env.FACTORY_BUILTIN_WORKER === "1" && process.env.FACTORY_SOURCE_DIR
        ? {
            agents: new AgentSignIns({
              homes: join(process.env.FACTORY_SOURCE_DIR, "home"),
              path: process.env.PATH ?? "",
            }),
          }
        : {}),
      // The same calls the Slack chat makes when the owner approves there.
      projects: githubProjects(storedTokens),
      ...(() => {
        const appReleases = new AppReleaseStore(databasePath);
        const app = githubApp(storedTokens);
        const appProduction = new AppProductionStore(databasePath);
        const watch = new ProductionWatchStore(databasePath);
        const submissions = new StoreSubmissionStore(databasePath);
        const reach = reachChecker();
        // The account and its workers.dev name rarely change, so they are asked about once in a while.
        let known: { token: string; at: number; facts: { account: string; subdomain: string } } | undefined;

        return {
          apps: {
            overview: () => {
              const token = storedTokens.read("cloudflare");
              const read = token ? cloudflareRead({ token }) : null;

              return appOverview({
                apps: () => appReleases.appRepositories(),
                production: (id) => appProduction.production(id),
                lastReleased: (id) => appProduction.lastReleased(id),
                latestRelease: (id) => appProduction.latestRelease(id),
                uptime: (id, target) => watch.uptime(id, target),
                errorKinds: (id, stage) => watch.kinds(id, stage),
                submission: (id) => submissions.latest(id),
                cloudflare:
                  read && token
                    ? {
                        facts: async () => {
                          if (known && known.token === token && Date.now() - known.at < 600_000) {
                            return known.facts;
                          }

                          const account = await read.account();
                          const facts = { account, subdomain: await read.subdomain(account) };
                          known = { token, at: Date.now(), facts };

                          return facts;
                        },
                      }
                    : null,
                reach,
                // Read from the last commit staging reported on; before that, the ID is worked out from the name.
                bundleId: async (repository) => {
                  if (!repository.releasedSha || repository.phone === false) {
                    return null;
                  }

                  const config = await githubChecklist(storedTokens).file(
                    repository.owner,
                    repository.name,
                    appConfigPath,
                    repository.releasedSha,
                  );

                  return configBundleId(config);
                },
              });
            },
          },
          appReleases,
          checklist: {
            isApp: (id: string) => appReleases.isApp(id),
            run: (repository: { id: string; owner: string; name: string; defaultBranch: string }) =>
              appChecklist(
                { ...repository, phone: repositories?.hasPhoneApp(repository.id) ?? true },
                githubChecklist(storedTokens),
                appProduction,
                watchingChecklist(storedTokens, watch),
              ),
          },
          // A shared secret saved in Settings reaches the apps that already exist.
          copySharedSecrets: (saved) =>
            copySharedSecretsToApps({ app, apps: appReleases, ...(saved ? { saved } : {}) }),
        };
      })(),
      audit,
      goals,
      designs: new DesignStore(databasePath),
      decisions,
      releases,
      agentModels: new AgentModelStore(databasePath),
      limits: new LimitStore(databasePath),
      lead: new LeadStore(databasePath, { secretKey }),
      slack: (() => {
        const store = new SlackStore(databasePath);

        return {
          owner: () => store.owner(),
          setOwner: (owner: string | null) => store.setOwner(owner),
          problem: () => store.problem(),
          test: async () => {
            const owner = store.owner();
            const bot = storedTokens.read("slack_bot");
            const app = storedTokens.read("slack_app");

            if (!owner || !bot || !app) {
              return "not_set_up";
            }

            try {
              // Both tokens are tried: one sends the messages, the other brings the replies back.
              await socketUrl(app);
              await postMessage(bot, owner, {
                text: "Factory can reach you here. Write status to see what waits for you.",
              });
            } catch (error) {
              return error instanceof SlackApiError ? error.code : "unexpected_error";
            }

            store.setProblem(null);

            return null;
          },
        };
      })(),
      storageSize: (() => {
        const storage = new StorageMaintenance(databasePath);
        return () => storage.size();
      })(),
      info: (() => {
        const processes = new FactoryProcessStore(databasePath);
        const commit = factoryCommit();
        // Close enough to when this process started: the admin API is built on the first request.
        const startedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
        return () => factoryInfo({ commit, startedAt, worker: processes.worker() });
      })(),
      releasePublisher: () => {
        const token = storedTokens.read("github_publish");
        return token ? githubReleases({ token }) : null;
      },
      // Local mode points this at the in-process worker's folder; nothing else is ever read.
      source: sourceBrowser({
        root: process.env.FACTORY_SOURCE_DIR?.trim() || null,
        // Job slots are wiped after each job; their branches are copied here.
        keptRoot: process.env.FACTORY_SHARED_DIR ? join(process.env.FACTORY_SHARED_DIR, "kept") : null,
      }),
      builtInPlaybooks: () => readBuiltInPlaybooks(join(process.cwd(), "playbook")),
      isIdempotencyConflict: (error) => error instanceof IdempotencyConflictError,
    });
    startClaimMaintenance(databasePath);
    globalThis.factoryAdminApi = api;

    return api;
  } catch (error) {
    releases?.close();
    decisions?.close();
    goals?.close();
    audit?.close();
    tokens?.close();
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
          retryable: true,
        },
      },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
