import { ActionsSecretError } from "../scm/github-secrets.ts";
import { watchableHost } from "../server/production-uptime.ts";
import type { AppProduction, ProductionRelease } from "../storage/app-production.ts";
import type { UptimeTarget } from "../storage/production-watch.ts";
import { actionsSecretNames, requiredSharedSecrets, webOnlySharedSecrets } from "../storage/tokens.ts";
import { CloudflareReadError } from "./cloudflare-read.ts";
import { ExpoReadError, type ExpoUsage } from "./expo-read.ts";
import { ReleasePublishError } from "./github.ts";
import { lastReleaseMarker } from "./marker.ts";
import { lastProductionMarker } from "./production-marker.ts";

// What an app repository still lacks before it can go to production, worked out from GitHub on every call and never
// from memory. The one thing read from the factory's own database is the newest release's state, which the factory owns.
// Only secret names are read: GitHub never sends their values and nothing here asks for them.

export type ChecklistItem = {
  item: string;
  /** done: nothing to do. owner: the owner has to act. factory: the factory is on it or waits for a trigger. failed: it went wrong or could not be read. */
  state: "done" | "owner" | "factory" | "failed";
  detail?: string;
};

type Comment = { id?: number; author: string; bot?: boolean; body: string };

export type ChecklistGithub = {
  /** Names of the Actions secrets. */
  secretNames(owner: string, name: string): Promise<string[]>;
  /** The newest commits of a branch, newest first. */
  recentCommits(owner: string, name: string, branch: string, limit: number): Promise<{ sha: string }[]>;
  file(owner: string, name: string, path: string, commit: string): Promise<string>;
  /** The newest run of a workflow file, or null when it never ran. */
  latestRun(
    owner: string,
    name: string,
    workflow: string,
  ): Promise<{ status: string; conclusion: string | null } | null>;
  comments(owner: string, name: string, commit: string): Promise<Comment[]>;
};

export type ChecklistStore = {
  production(repositoryId: string): AppProduction;
  latestRelease(repositoryId: string): ProductionRelease | null;
};

/**
 * What the watching items read. `cloudflare` and `expo` are null when that token is not set. They are called
 * with no argument and hand back no token: the token stays inside them.
 */
export type ChecklistWatching = {
  cloudflare: (() => Promise<string>) | null;
  expo: (() => Promise<ExpoUsage>) | null;
  /** The stored App Review contact (JSON text), or undefined when none is saved. */
  reviewContact: () => string | undefined;
  uptime(
    repositoryId: string,
    target: UptimeTarget,
  ): { failures: number; downSince: number | null; announcedDown: boolean; checkedAt: number } | null;
};

/** `phone` is false for a product with no phone app: it has no Expo, App Store or App Review items. */
type Repository = { id: string; owner: string; name: string; defaultBranch: string; phone?: boolean };

const settingsLink = "Settings → Shared by every app (/settings)";
const contactLink = "Settings → App Review contact (/settings#review-contact)";
const readTokensLink = "Settings → Shared by every app (/settings)";
const placeholder = "EAS_PROJECT_ID_PLACEHOLDER";
const appConfig = "apps/mobile/app.config.ts";
// How far back a staging result is looked for, since the newest commit may not have been run yet.
const stagingLookback = 5;
const ascNames = [
  actionsSecretNames.app_store_connect_key,
  actionsSecretNames.app_store_connect_key_id,
  actionsSecretNames.app_store_connect_issuer,
];
const requiredNames = requiredSharedSecrets.map((name) => actionsSecretNames[name]);
const webOnlyNames = webOnlySharedSecrets.map((name) => actionsSecretNames[name]);

// Only these errors carry plain words; anything else may hold a header or a body, so it is not shown.
function words(error: unknown): string {
  return error instanceof ReleasePublishError ||
    error instanceof ActionsSecretError ||
    error instanceof CloudflareReadError ||
    error instanceof ExpoReadError
    ? error.message
    : "GitHub could not be reached.";
}

/** Each item is checked on its own, so one that cannot be read does not hide the others. */
export async function appChecklist(
  repository: Repository,
  github: ChecklistGithub,
  store: ChecklistStore,
  watching: ChecklistWatching,
): Promise<ChecklistItem[]> {
  const { owner, name } = repository;
  const once = <T>(read: () => Promise<T>) => {
    let started: Promise<T> | undefined;

    return () => {
      started ??= read();

      return started;
    };
  };
  const phone = repository.phone !== false;
  const secrets = once(() => github.secretNames(owner, name));
  const recent = once(() => github.recentCommits(owner, name, repository.defaultBranch, stagingLookback));
  const check = async (item: string, read: () => Promise<Omit<ChecklistItem, "item">>): Promise<ChecklistItem> => {
    try {
      return { item, ...(await read()) };
    } catch (error) {
      return { item, state: "failed", detail: words(error) };
    }
  };

  return [
    await check("Shared secrets are set", async () => {
      const set = await secrets();
      const missing = (phone ? requiredNames : webOnlyNames).filter((secret) => !set.includes(secret));

      return missing.length === 0
        ? { state: "done" }
        : { state: "owner", detail: `Add ${missing.join(", ")} in ${settingsLink}, then they are copied to the app.` };
    }),
    ...(phone
      ? [
          await check("Expo project ID is filled in", async () => {
            const head = (await recent())[0];

            if (!head) {
              return { state: "factory", detail: "The repository has no commits yet." };
            }

            return (await github.file(owner, name, appConfig, head.sha)).includes(placeholder)
              ? {
                  state: "owner",
                  detail: `Put the Expo project ID and Expo account in ${appConfig} (run npx eas-cli init, or create it on expo.dev).`,
                }
              : { state: "done" };
          }),
        ]
      : []),
    await check("Staging is set up", async () => {
      const run = await github.latestRun(owner, name, "setup-staging.yml");

      if (!run) {
        return { state: "factory", detail: "The staging setup has not run yet." };
      }

      if (run.status !== "completed") {
        return { state: "factory", detail: "The staging setup is running." };
      }

      return run.conclusion === "success"
        ? { state: "done" }
        : {
            state: "failed",
            detail: `The last staging setup run ended with ${run.conclusion ?? "no result"}. Check it on GitHub.`,
          };
    }),
    await check("Staging works", async () => {
      for (const commit of await recent()) {
        const marker = lastReleaseMarker(await github.comments(owner, name, commit.sha));

        if (marker) {
          return marker.ok
            ? { state: "done" }
            : { state: "failed", detail: marker.reason ?? "The last staging run failed." };
        }
      }

      return { state: "factory", detail: "No staging result has been reported yet." };
    }),
    ...(phone
      ? [
          await check("App Store Connect key is set", async () => {
            const set = await secrets();
            const missing = ascNames.filter((secret) => !set.includes(secret));

            return missing.length === 0
              ? { state: "done" }
              : {
                  state: "owner",
                  detail: `Add ${missing.join(", ")} in ${settingsLink}. It is needed for the first phone build.`,
                };
          }),
        ]
      : []),
    await check("Production is set up", async () => {
      const setup = store.production(repository.id);

      if (!setup.setupSha) {
        return { state: "owner", detail: "Tap Set up production in Slack when it is offered." };
      }

      // Comments from before the tap belong to an earlier try, as the watcher reads them.
      const comments = (await github.comments(owner, name, setup.setupSha)).filter(
        (comment) => (comment.id ?? 0) > setup.setupAfter,
      );
      const marker = lastProductionMarker(comments, "setup");

      if (!marker) {
        // No result for 75 minutes marks setup failed, and the button is back: say so instead of waiting for good.
        return setup.setupState === "failed"
          ? { state: "failed", detail: "Setting up production had no result. Tap Set up production to retry." }
          : { state: "factory", detail: "Waiting for the result of the production setup." };
      }

      return marker.ok
        ? { state: "done" }
        : { state: "failed", detail: marker.reason ?? "Setting up production failed. Tap Set up production to retry." };
    }),
    await check("Production release", async () => releaseState(store.latestRelease(repository.id))),
    await check("Production is being watched", async () => {
      const apiUrl = store.production(repository.id).apiUrl;

      if (!apiUrl) {
        return {
          state: "factory",
          detail: "The production address is not known yet. It arrives with the next setup or release result.",
        };
      }

      if (!watchableHost(apiUrl)) {
        return {
          state: "failed",
          detail:
            "The production address is not one the factory checks (localhost, an IP address or a name with no dot).",
        };
      }

      const last = watching.uptime(repository.id, "api");

      if (!last) {
        return { state: "factory", detail: "The first uptime check has not run yet." };
      }

      return last.failures === 0
        ? { state: "done" }
        : { state: "failed", detail: "The last uptime check of the API failed. Check the app's address." };
    }),
    await check("The Cloudflare token can read errors and usage", async () => {
      if (!watching.cloudflare) {
        return {
          state: "owner",
          detail: `Add the Cloudflare token in ${readTokensLink}, with Account Analytics: Read and Workers Observability: Read. Without it errors and usage are not watched.`,
        };
      }

      await watching.cloudflare();

      return { state: "done" };
    }),
    ...(phone
      ? [
          await check("The Expo token can read usage", async () => {
            if (!watching.expo) {
              return {
                state: "owner",
                detail: `Add the Expo token in ${readTokensLink}. Without it Expo usage is not watched.`,
              };
            }

            const usage = await watching.expo();

            return usage.updatesMau !== undefined || usage.builds !== undefined
              ? { state: "done" }
              : { state: "failed", detail: "Expo usage could not be read." };
          }),
        ]
      : []),
    ...(phone
      ? [
          await check("App Review contact given", async () => {
            const fields = ["firstName", "lastName", "phone", "email"];
            const waiting = {
              state: "owner" as const,
              detail: `Add the App Review contact (first name, last name, phone and email) in ${contactLink}. Apple requires it to review the app. The email in it is also shown on the app's support page, so use an address you're happy to publish.`,
            };
            const stored = watching.reviewContact();

            if (stored === undefined) {
              return waiting;
            }

            try {
              const parsed: unknown = JSON.parse(stored);
              const complete =
                typeof parsed === "object" &&
                parsed !== null &&
                fields.every((field) => {
                  const value = (parsed as Record<string, unknown>)[field];

                  return typeof value === "string" && value.trim() !== "";
                });

              if (!complete) {
                return waiting;
              }
            } catch {
              return waiting;
            }

            // The factory's value is complete; the app's workflow reads the repository's own secret. An unreadable list
            // fails the item through check(), like the other secret items.
            return (await secrets()).includes(actionsSecretNames.app_review_contact)
              ? { state: "done" }
              : {
                  state: "owner",
                  detail: `The App Review contact is saved, but the app has no ${actionsSecretNames.app_review_contact} secret yet. Save it again in ${contactLink}, then it is copied to the app.`,
                };
          }),
        ]
      : []),
  ];
}

function releaseState(latest: ProductionRelease | null): Omit<ChecklistItem, "item"> {
  if (!latest) {
    return {
      state: "factory",
      detail: "No release yet. The factory proposes one when a goal is done and staging is quiet.",
    };
  }

  const version = `v${latest.version}`;

  switch (latest.state) {
    case "released":
      return { state: "done", detail: `${version} is live.` };
    case "proposed":
      return { state: "owner", detail: `${version} waits for your tap on Release.` };
    case "releasing":
      return { state: "factory", detail: `${version} is being released.` };
    case "rolled_back":
      return { state: "failed", detail: `${version} was rolled back. ${latest.reason ?? ""}`.trim() };
    case "failed":
      return { state: "failed", detail: `${version} failed. ${latest.reason ?? ""}`.trim() };
    default:
      return {
        state: "factory",
        detail: `${version} was not released. The factory proposes again after the next goal.`,
      };
  }
}
