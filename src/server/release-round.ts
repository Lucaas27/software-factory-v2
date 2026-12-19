import { cloudflareRead } from "../releases/cloudflare-read.ts";
import { githubCommits } from "../releases/commits.ts";
import { expoRead } from "../releases/expo-read.ts";
import { githubReleases } from "../releases/github.ts";
import { type ProposalDeps, proposeReleases } from "../releases/production-proposal.ts";
import { neverSent, postMessage, SlackApiError, type SlackFetch } from "../slack/client.ts";
import { releaseMessage, type SlackText } from "../slack/messages.ts";
import { AppProductionStore } from "../storage/app-production.ts";
import { AppReleaseStore } from "../storage/app-releases.ts";
import { GoalStore } from "../storage/goals.ts";
import { ProductionWatchStore } from "../storage/production-watch.ts";
import { RepositoryStore } from "../storage/repositories.ts";
import { SlackStore } from "../storage/slack.ts";
import { StoreSubmissionStore } from "../storage/store-submissions.ts";
import { TokenStore } from "../storage/tokens.ts";
import { githubProduction } from "./production-actions.ts";
import { checkErrors, errorsMemory } from "./production-errors.ts";
import { checkUptime } from "./production-uptime.ts";
import { watchProduction } from "./production-watch.ts";
import { cause, type ReleaseWatchDeps, watchReleases } from "./release-watch.ts";
import { followStoreReviews } from "./store-review.ts";
import { afterRelease, type StoreSubmitDeps } from "./store-submit.ts";
import { checkUsage } from "./usage-check.ts";

// The round that tells the owner, in Slack, what each merge to an app repository did on the phone. It reads GitHub with
// the publish token and posts as the Slack app to the owner. Without either, or without the owner, it does nothing and
// marks nothing, so nothing is lost: it follows the repository's commits from the root on once all three are there.
// The uptime check needs only the owner and the bot token; the error check also needs the Cloudflare read token.
// The error and usage checks call Cloudflare and Expo, which can be slow, so each runs on its own: a round starts it
// without waiting, and skips it while its last run is still going. A slow answer never delays the uptime check.

export type ReleaseRound = {
  run: () => Promise<void>;
  /** Resolves when the error, usage and store steps that a round started have finished; for tests. */
  idle: () => Promise<void>;
  close: () => void;
};

export function createReleaseRound(
  databasePath: string,
  options: {
    secretKey?: Buffer;
    /** Reads commits and comments; set only by tests. */
    github?: () => ReleaseWatchDeps["github"] & ProposalDeps["github"];
    /** Makes GitHub releases; set only by tests. */
    releases?: () => ReturnType<typeof githubReleases>;
    fetcher?: SlackFetch;
    /** Reaches the apps' production addresses; set only by tests. */
    uptimeFetcher?: typeof fetch;
    /** Reaches Cloudflare's API with the read token; set only by tests. */
    cloudflareFetcher?: typeof fetch;
    /** Reaches Expo's API with the read token; set only by tests. */
    expoFetcher?: typeof fetch;
    /** Starts a workflow with the owner's sign-in token; set only by tests. */
    dispatch?: StoreSubmitDeps["dispatch"];
    now?: () => number;
  },
): ReleaseRound {
  const store = new AppReleaseStore(databasePath);
  const production = new AppProductionStore(databasePath);
  const goals = new GoalStore(databasePath);
  const repositories = new RepositoryStore(databasePath);
  const tokens = new TokenStore(databasePath, { secretKey: options.secretKey });
  const slack = new SlackStore(databasePath);
  const watch = new ProductionWatchStore(databasePath);
  const submissions = new StoreSubmissionStore(databasePath);
  const fetcher = options.fetcher ?? fetch;
  const errors = errorsMemory();
  let running = false;
  let closed = false;
  // The steps a round started and did not wait for, each with its own in-progress flag.
  const background = new Set<Promise<void>>();
  const inProgress = new Set<string>();
  const start = (name: string, step: () => Promise<void>) => {
    if (closed || inProgress.has(name)) {
      return;
    }

    inProgress.add(name);

    const done: Promise<void> = (async () => {
      try {
        await step();
      } catch (error) {
        // A store closed under a step by shutdown is not worth a line.
        if (!closed) {
          console.error(`[${name}] the ${name} check failed: ${cause(error)}`);
        }
      } finally {
        inProgress.delete(name);
      }
    })();

    background.add(done);
    void done.then(() => background.delete(done));
  };

  return {
    run: async () => {
      if (running || closed) {
        return;
      }

      running = true;

      try {
        const owner = slack.owner();
        const bot = tokens.read("slack_bot");
        const token = tokens.read("github_publish");

        // The uptime check reads no GitHub, so it runs whenever Slack can be told, with or without the publish token.
        if (owner && bot) {
          try {
            await checkUptime({
              production,
              watch,
              repositories,
              fetcher: options.uptimeFetcher ?? fetch,
              now: options.now ?? Date.now,
              // A post Slack never takes is not caught here: the state stays unrecorded and silent, and the cause is logged.
              announce: async (_repository, text) => {
                await postMessage(bot, owner, text, fetcher);
              },
            });
          } catch (error) {
            console.error(`[uptime] the uptime check failed: ${cause(error)}`);
          }
        }

        // New kinds of error are read from Cloudflare with its own read token, not GitHub. Without the token, or while it
        // is refused, this step is quiet; a refusal is logged once an hour per cause.
        const cloudflareToken = tokens.read("cloudflare_read");

        if (owner && bot && cloudflareToken) {
          start("errors", () =>
            checkErrors({
              production,
              watch,
              repositories,
              read: cloudflareRead({ token: cloudflareToken, fetcher: options.cloudflareFetcher ?? fetch }),
              memory: errors,
              now: options.now ?? Date.now,
              announce: async (_repository, text) => {
                await postMessage(bot, owner, text, fetcher);
              },
            }),
          );
        }

        // The daily usage check: Cloudflare's own numbers (read token), Resend's through Workers Logs, Expo's with its read
        // token. It runs without either token and lists what it could not read.
        if (owner && bot) {
          const expoToken = tokens.read("expo_read");

          start("usage", () =>
            checkUsage({
              production,
              watch,
              repositories,
              cloudflare: cloudflareToken
                ? cloudflareRead({ token: cloudflareToken, fetcher: options.cloudflareFetcher ?? fetch })
                : undefined,
              expo: expoToken ? expoRead({ token: expoToken, fetcher: options.expoFetcher ?? fetch }) : undefined,
              now: options.now ?? Date.now,
              announce: async (text) => {
                try {
                  await postMessage(bot, owner, text, fetcher);
                } catch (error) {
                  // A message Slack will never take is let go, once logged; any other failure is logged by the caller.
                  if (!(error instanceof SlackApiError && neverSent.has(error.code))) {
                    throw error;
                  }

                  console.error(`[usage] Slack would not take a message: ${error.code}`);
                }
              },
            }),
          );
        }

        // Everything below reads GitHub.
        if (!token) {
          return;
        }

        const reader = options.github?.() ?? githubCommits({ token });

        if (owner && bot) {
          try {
            await watchReleases({
              store,
              github: reader,
              ...(options.now ? { now: options.now } : {}),
              announce: async (repository, release) => {
                try {
                  await postMessage(
                    bot,
                    owner,
                    releaseMessage({ ...release, repository: `${repository.owner}/${repository.name}` }),
                    fetcher,
                  );
                } catch (error) {
                  // A message Slack will never take would hold the commits behind it for good, so it is let go.
                  if (!(error instanceof SlackApiError && neverSent.has(error.code))) {
                    throw error;
                  }

                  console.error(`[release] Slack would not take a message: ${error.code}`);
                }
              },
            });
          } catch (error) {
            console.error(`[release] the staging watch failed: ${cause(error)}`);
          }

          // Apple's review is followed on its own: it reads a comment list and may start a workflow, and neither should
          // slow the watches. Each message is recorded as a store message, so a reply in its thread is understood.
          if (owner && bot) {
            const post = async (message: SlackText, ref: string) => {
              try {
                const sent = await postMessage(bot, owner, message, fetcher);

                slack.noted({ kind: "store", ref, channel: sent.channel, ts: sent.ts });
              } catch (error) {
                // A message Slack will never take would hold the state back for good, so it is let go.
                if (!(error instanceof SlackApiError && neverSent.has(error.code))) {
                  throw error;
                }

                console.error(`[store] Slack would not take a message: ${error.code}`);
              }
            };

            start("store", () =>
              followStoreReviews({
                submissions,
                production,
                repositories,
                github: reader,
                dispatch: options.dispatch ?? githubProduction(tokens).dispatch,
                post,
                ...(options.now ? { now: options.now } : {}),
              }),
            );
          }

          // Its own try too: what production did is told even when the staging watch or the proposals fail.
          try {
            const post = async (message: SlackText, ref?: string) => {
              try {
                const sent = await postMessage(bot, owner, message, fetcher);

                // A message about a submission is recorded, so a reply to it reaches the owner's answer.
                if (ref) {
                  slack.noted({ kind: "store", ref, channel: sent.channel, ts: sent.ts });
                }
              } catch (error) {
                // A message Slack will never take would keep this result from being recorded for good.
                if (!(error instanceof SlackApiError && neverSent.has(error.code))) {
                  throw error;
                }

                console.error(`[production] Slack would not take a message: ${error.code}`);
              }
            };

            await watchProduction({
              production,
              repositories,
              github: reader,
              releases: options.releases?.() ?? githubReleases({ token }),
              ...(options.now ? { now: options.now } : {}),
              post,
              afterRelease: (release) =>
                afterRelease(
                  {
                    submissions,
                    production,
                    goals,
                    repositories,
                    github: reader,
                    // The owner's sign-in token, as for the Release button; read for each call.
                    dispatch: options.dispatch ?? githubProduction(tokens).dispatch,
                    post,
                    ...(options.now ? { now: options.now } : {}),
                  },
                  release,
                ),
            });
          } catch (error) {
            console.error(`[production] the production watch failed: ${cause(error)}`);
          }
        }

        // Its own try, so a failure here never stops the staging watcher on the next round (and the other way round).
        try {
          await proposeReleases({
            repositories: store,
            goals,
            production,
            watch,
            github: reader,
            ...(options.now ? { now: options.now } : {}),
          });
        } catch (error) {
          console.error(`[release] the production proposals failed: ${cause(error)}`);
        }
      } finally {
        running = false;
      }
    },
    idle: async () => {
      while (background.size > 0) {
        await Promise.allSettled([...background]);
      }
    },
    close: () => {
      // Steps still running find their stores closed, fail inside their own try, and stay quiet.
      closed = true;

      for (const one of [store, production, goals, repositories, tokens, slack, watch, submissions]) {
        one.close();
      }
    },
  };
}
