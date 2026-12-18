import { githubCommits } from "../releases/commits.ts";
import { neverSent, postMessage, SlackApiError, type SlackFetch } from "../slack/client.ts";
import { releaseMessage } from "../slack/messages.ts";
import { AppReleaseStore } from "../storage/app-releases.ts";
import { SlackStore } from "../storage/slack.ts";
import { TokenStore } from "../storage/tokens.ts";
import { type ReleaseWatchDeps, watchReleases } from "./release-watch.ts";

// The round that tells the owner, in Slack, what each merge to an app repository did on the phone. It reads GitHub with
// the publish token and posts as the Slack app to the owner. Without either, or without the owner, it does nothing and
// marks nothing, so nothing is lost: it follows the repository's commits from the root on once all three are there.

export type ReleaseRound = { run: () => Promise<void>; close: () => void };

export function createReleaseRound(
  databasePath: string,
  options: {
    secretKey?: Buffer;
    /** Reads commits and comments; set only by tests. */
    github?: () => ReleaseWatchDeps["github"];
    fetcher?: SlackFetch;
    now?: () => number;
  },
): ReleaseRound {
  const store = new AppReleaseStore(databasePath);
  const tokens = new TokenStore(databasePath, { secretKey: options.secretKey });
  const slack = new SlackStore(databasePath);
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

        if (!owner || !bot || !token) {
          return;
        }

        const reader = options.github?.() ?? githubCommits({ token });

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
      } finally {
        running = false;
      }
    },
    close: () => {
      closed = true;

      for (const one of [store, tokens, slack]) {
        one.close();
      }
    },
  };
}
