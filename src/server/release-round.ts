import { githubCommits } from "../releases/commits.ts";
import { githubReleases } from "../releases/github.ts";
import { type ProposalDeps, proposeReleases } from "../releases/production-proposal.ts";
import { neverSent, postMessage, SlackApiError, type SlackFetch } from "../slack/client.ts";
import { releaseMessage } from "../slack/messages.ts";
import { AppProductionStore } from "../storage/app-production.ts";
import { AppReleaseStore } from "../storage/app-releases.ts";
import { GoalStore } from "../storage/goals.ts";
import { ProductionWatchStore } from "../storage/production-watch.ts";
import { RepositoryStore } from "../storage/repositories.ts";
import { SlackStore } from "../storage/slack.ts";
import { TokenStore } from "../storage/tokens.ts";
import { checkUptime } from "./production-uptime.ts";
import { watchProduction } from "./production-watch.ts";
import { cause, type ReleaseWatchDeps, watchReleases } from "./release-watch.ts";

// The round that tells the owner, in Slack, what each merge to an app repository did on the phone. It reads GitHub with
// the publish token and posts as the Slack app to the owner. Without either, or without the owner, it does nothing and
// marks nothing, so nothing is lost: it follows the repository's commits from the root on once all three are there.
// The uptime check needs only the owner and the bot token.

export type ReleaseRound = { run: () => Promise<void>; close: () => void };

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
  const fetcher = options.fetcher ?? fetch;
  let running = false;
  let closed = false;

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
              announce: async (_repository, text) => {
                try {
                  await postMessage(bot, owner, text, fetcher);
                } catch (error) {
                  // A message Slack will never take would keep the state from being recorded for good.
                  if (!(error instanceof SlackApiError && neverSent.has(error.code))) {
                    throw error;
                  }

                  console.error(`[uptime] Slack would not take a message: ${error.code}`);
                }
              },
            });
          } catch (error) {
            console.error(`[uptime] the uptime check failed: ${cause(error)}`);
          }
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

          // Its own try too: what production did is told even when the staging watch or the proposals fail.
          try {
            await watchProduction({
              production,
              repositories,
              github: reader,
              releases: options.releases?.() ?? githubReleases({ token }),
              ...(options.now ? { now: options.now } : {}),
              post: async (message) => {
                try {
                  await postMessage(bot, owner, message, fetcher);
                } catch (error) {
                  // A message Slack will never take would keep this result from being recorded for good.
                  if (!(error instanceof SlackApiError && neverSent.has(error.code))) {
                    throw error;
                  }

                  console.error(`[production] Slack would not take a message: ${error.code}`);
                }
              },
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
    close: () => {
      closed = true;

      for (const one of [store, production, goals, repositories, tokens, slack, watch]) {
        one.close();
      }
    },
  };
}
