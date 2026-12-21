import { configBundleId, configExpoOwner } from "../releases/bundle-id.ts";
import type { AppProduction, ProductionRelease, SetupState } from "../storage/app-production.ts";
import type { AppRepository, StagingLinks } from "../storage/app-releases.ts";
import type { UptimeTarget, WatchStage } from "../storage/production-watch.ts";
import { bundleId, slugOf } from "./app-template.ts";
import { workerName } from "./production-errors.ts";

// What the Apps page shows: for each app, where its stages live, whether they answer, and what the factory knows that
// helps to tell the apps apart and to find what went wrong. Nothing here is written; it is all read.

export type Reach = { state: "answers" | "no_answer" | "unchecked"; status: number | null };
export type Place = {
  worker: string;
  url: string | null;
  // True when the address is one a setup or release reported, false when it is worked out from the app's name.
  recorded: boolean;
  reach: Reach;
  dashboard: string | null;
};
export type Uptime = { failures: number; downSince: number | null; announcedDown: boolean; checkedAt: number };
export type StoredErrorKind = {
  fingerprint: string;
  sample: string;
  count: number;
  firstSeen: number;
  lastSeen: number;
  announced: boolean;
};

export type AppOverview = {
  id: string;
  owner: string;
  name: string;
  slug: string;
  github: string;
  /** False for a product that is its web app alone: it has no bundle IDs or store state to show. */
  phone: boolean;
  bundleIds: { production: string; staging: string };
  databases: {
    production: string;
    staging: string;
    productionId: string | null;
    dashboard: Record<"staging" | "production", string | null>;
  };
  /** The R2 bucket each stage keeps its files in. */
  files: { production: string; staging: string; dashboard: Record<"staging" | "production", string | null> };
  /** The app's Expo project: null for a web-only app, or until its config names the Expo account. */
  expo: { project: string; builds: string; updates: string } | null;
  /** The phone app published as a web page on staging, as staging last reported it. */
  phonePreview: string | null;
  setup: SetupState;
  places: Record<"staging" | "production", { api: Place; web: Place }>;
  staging: { lastOkSha: string | null; lastOkAt: string | null; lastFailedAt: string | null };
  release: {
    live: { version: string; sha: string; finishedAt: string | null } | null;
    latest: { version: string; state: string; finishedAt: string | null; reason: string | null } | null;
  };
  store: {
    state: string;
    version: string | null;
    appId: string | null;
    link: string | null;
    reason: string | null;
  } | null;
  watching: {
    uptime: Record<UptimeTarget, Uptime | null>;
    errors: { stage: WatchStage; sample: string; count: number; lastSeen: number }[];
  };
};

export type CloudflareFacts = { account: string | null; subdomain: string | null; problem: string | null };

export type AppOverviewDeps = {
  apps(): AppRepository[];
  production(repositoryId: string): AppProduction;
  lastReleased(repositoryId: string): ProductionRelease | null;
  latestRelease(repositoryId: string): ProductionRelease | null;
  uptime(repositoryId: string, target: UptimeTarget): Uptime | null;
  errorKinds(repositoryId: string, stage: WatchStage): StoredErrorKind[];
  submission(repositoryId: string): {
    state: string;
    version: string | null;
    appId: string | null;
    reason: string | null;
  } | null;
  /** Null without a Cloudflare token. */
  cloudflare: { facts(): Promise<{ account: string; subdomain: string }> } | null;
  /** Asks one address once. The caller has already checked that the address is one worth asking. */
  reach(url: string): Promise<Reach>;
  /** The app's mobile config; null, missing or failing means the bundle ID is worked out from the name. */
  config?(repository: AppRepository): Promise<string | null>;
  stagingLinks?(repositoryId: string): StagingLinks;
};

const unchecked: Reach = { state: "unchecked", status: null };
const errorsPerStage = 5;

/** Only a plain https address under workers.dev is ever asked: a marker's address is not trusted further than that. */
export function worthAsking(url: string | null): url is string {
  if (!url) {
    return false;
  }

  try {
    const parsed = new URL(url);

    return parsed.protocol === "https:" && parsed.hostname.endsWith(".workers.dev") && parsed.port === "";
  } catch {
    return false;
  }
}

async function cloudflareFacts(deps: AppOverviewDeps): Promise<CloudflareFacts> {
  if (!deps.cloudflare) {
    return {
      account: null,
      subdomain: null,
      problem: "Save the Cloudflare token in Settings to see the staging addresses and the links to Cloudflare.",
    };
  }

  try {
    const { account, subdomain } = await deps.cloudflare.facts();

    return { account, subdomain, problem: null };
  } catch (error) {
    // The messages come from the Cloudflare reader, which writes them to say nothing but what went wrong.
    return {
      account: null,
      subdomain: null,
      problem: error instanceof Error ? error.message : "Cloudflare could not be asked.",
    };
  }
}

export async function appOverview(
  deps: AppOverviewDeps,
): Promise<{ apps: AppOverview[]; cloudflare: CloudflareFacts }> {
  const cloudflare = await cloudflareFacts(deps);

  const ask = async (url: string | null): Promise<Reach> => {
    if (!worthAsking(url)) {
      return unchecked;
    }

    try {
      return await deps.reach(url);
    } catch {
      return { state: "no_answer", status: null };
    }
  };

  const apps = await Promise.all(
    deps.apps().map(async (repository): Promise<AppOverview> => {
      const slug = slugOf(repository.name);
      const production = deps.production(repository.id);
      const deployed = production.setupState === "done";
      const names = {
        stagingApi: workerName(slug, "api-staging"),
        stagingWeb: workerName(slug, "web-staging"),
        productionApi: workerName(slug, "api-production"),
        productionWeb: workerName(slug, "web-production"),
      };
      const derived = (worker: string) =>
        cloudflare.subdomain ? `https://${worker}.${cloudflare.subdomain}.workers.dev` : null;
      const dashboard = (worker: string) =>
        cloudflare.account
          ? `https://dash.cloudflare.com/?to=/${cloudflare.account}/workers/services/view/${worker}/production`
          : null;
      const place = async (
        worker: string,
        url: string | null,
        recorded: boolean,
        path: string,
        asking: boolean,
      ): Promise<Place> => ({
        worker,
        url,
        recorded,
        reach: asking && url !== null ? await ask(new URL(path, url).href) : unchecked,
        dashboard: dashboard(worker),
      });
      // A production address is only asked once setup has finished; before that the Workers do not exist.
      const productionUrl = (recorded: string | null, worker: string) =>
        recorded ? { url: recorded, recorded: true } : { url: deployed ? derived(worker) : null, recorded: false };
      const productionApi = productionUrl(production.apiUrl, names.productionApi);
      const productionWeb = productionUrl(production.webUrl, names.productionWeb);

      const [stagingApi, stagingWeb, prodApi, prodWeb] = await Promise.all([
        place(names.stagingApi, derived(names.stagingApi), false, "/health", true),
        place(names.stagingWeb, derived(names.stagingWeb), false, "/", true),
        place(names.productionApi, productionApi.url, productionApi.recorded, "/health", deployed),
        place(names.productionWeb, productionWeb.url, productionWeb.recorded, "/", deployed),
      ]);
      const phone = repository.phone !== false;
      const config = (await deps.config?.(repository).catch(() => null)) ?? "";
      const ownId = configBundleId(config) ?? bundleId(repository.owner, repository.name);
      const expoOwner = phone ? configExpoOwner(config) : null;
      const expoProject = expoOwner ? `https://expo.dev/accounts/${expoOwner}/projects/${slug}` : null;
      const preview = phone ? (deps.stagingLinks?.(repository.id).phone ?? null) : null;
      const cf = (path: string) =>
        cloudflare.account ? `https://dash.cloudflare.com/${cloudflare.account}/${path}` : null;
      const bucket = (stage: string) => `${slug}-${stage}-files`;
      const live = deps.lastReleased(repository.id);
      const latest = deps.latestRelease(repository.id);
      const submission = deps.submission(repository.id);
      const errors = (["production", "staging"] as const).flatMap((stage) =>
        deps
          .errorKinds(repository.id, stage)
          .sort((a, b) => b.lastSeen - a.lastSeen)
          .slice(0, errorsPerStage)
          .map((kind) => ({ stage, sample: kind.sample, count: kind.count, lastSeen: kind.lastSeen })),
      );

      return {
        id: repository.id,
        owner: repository.owner,
        name: repository.name,
        slug,
        github: `https://github.com/${repository.owner}/${repository.name}`,
        phone,
        bundleIds: { production: ownId, staging: `${ownId}.staging` },
        databases: {
          production: `${slug}-production`,
          staging: `${slug}-staging`,
          productionId: production.databaseId,
          // Staging's database ID is not recorded, so its link is the account's list of databases.
          dashboard: {
            staging: cf("workers/d1"),
            production: cf(production.databaseId ? `workers/d1/databases/${production.databaseId}` : "workers/d1"),
          },
        },
        files: {
          production: bucket("production"),
          staging: bucket("staging"),
          dashboard: {
            staging: cf(`r2/default/buckets/${bucket("staging")}`),
            production: cf(`r2/default/buckets/${bucket("production")}`),
          },
        },
        expo: expoProject
          ? { project: expoProject, builds: `${expoProject}/builds`, updates: `${expoProject}/updates` }
          : null,
        // Only a workers.dev address becomes a link: the marker that reported it is not trusted further.
        phonePreview: worthAsking(preview) ? preview : null,
        setup: production.setupState,
        places: { staging: { api: stagingApi, web: stagingWeb }, production: { api: prodApi, web: prodWeb } },
        staging: {
          lastOkSha: repository.lastOkSha,
          lastOkAt: repository.lastOkAt,
          lastFailedAt: repository.lastFailedAt,
        },
        release: {
          live: live ? { version: live.version, sha: live.sha, finishedAt: live.finishedAt } : null,
          latest: latest
            ? { version: latest.version, state: latest.state, finishedAt: latest.finishedAt, reason: latest.reason }
            : null,
        },
        store:
          submission && phone
            ? {
                state: submission.state,
                version: submission.version,
                appId: submission.appId,
                link:
                  submission.appId && /^\d{1,20}$/.test(submission.appId)
                    ? `https://apps.apple.com/app/id${submission.appId}`
                    : null,
                reason: submission.reason,
              }
            : null,
        watching: {
          uptime: { api: deps.uptime(repository.id, "api"), web: deps.uptime(repository.id, "web") },
          errors,
        },
      };
    }),
  );

  return { apps, cloudflare };
}
