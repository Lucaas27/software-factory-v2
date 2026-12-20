import { PullRequestClient } from "../delivery/providers.ts";
import { deliverDue, readSlackConfig } from "../notifications/slack.ts";
import { releaseAutomatically } from "../releases/automatic.ts";
import { githubReleases } from "../releases/github.ts";
import { parseSecretKey } from "../secrets/crypto.ts";
import { AuditStore } from "../storage/audit.ts";
import { ClaimStore } from "../storage/claims.ts";
import { GoalStore } from "../storage/goals.ts";
import { JobStore } from "../storage/jobs.ts";
import { StorageMaintenance } from "../storage/maintenance.ts";
import { NotificationStore } from "../storage/notifications.ts";
import { ReleaseStore } from "../storage/releases.ts";
import { RepositoryStore } from "../storage/repositories.ts";
import { SlackStore } from "../storage/slack.ts";
import { TokenStore } from "../storage/tokens.ts";
import { activityLog } from "./activity-log.ts";
import { GithubRenewal } from "./github-renewal.ts";
import { createLeadRound } from "./lead-round.ts";
import { mergePendingPullRequests } from "./merge-pending.ts";
import { type MergeChecker, markMergedDependencies } from "./merge-watch.ts";
import { createReleaseRound } from "./release-round.ts";
import { createSlackChat } from "./slack-chat.ts";

const maintenanceKey = Symbol.for("software-factory.claim-maintenance");
const intervalMs = 30_000;
// Pull requests nothing waits for are only checked for conflicts, so every tenth round (five minutes) is enough.
const fullCheckEvery = 10;
// Pull requests waiting to be merged are looked at this often.
const mergeEveryMs = 15_000;
// Old job detail is dropped and the file compacted at start and then every six hours.
const tidyEveryMs = 6 * 60 * 60 * 1_000;
// How often new activity is written to the log.
const activityEveryMs = 3_000;
// Repositories that release by themselves are looked at this often.
const releaseEveryMs = 10 * 60 * 1_000;
// Job changes waiting to be told to the owner are looked at this often.
const notifyEveryMs = 5_000;
// What waits for the lead agent is looked at this often. It costs nothing where no repository has one.
const leadEveryMs = 5_000;
// What waits for the owner is sent to Slack this often, where the Slack chat is set up.
const chatEveryMs = 5_000;
// What merges to app repositories did on the phone is told to Slack this often.
const releaseWatchEveryMs = 60_000;
// A GitHub sign-in that runs out is renewed before it does; this is how often that is looked at.
const renewEveryMs = 5 * 60 * 1_000;

type Maintenance = {
  databasePath: string;
  stop: () => void;
};

/** Start once per process after the server runtime is initialized. */
export function startClaimMaintenance(databasePath: string, mergeChecker?: () => MergeChecker | null): Maintenance {
  const state = globalThis as typeof globalThis & { [maintenanceKey]?: Maintenance };
  const existing = state[maintenanceKey];

  if (existing) {
    if (existing.databasePath !== databasePath) {
      throw new Error("Claim maintenance already uses a different database");
    }

    return existing;
  }

  const claims = new ClaimStore(databasePath);
  const jobs = new JobStore(databasePath);
  const storage = new StorageMaintenance(databasePath);
  const repositories = new RepositoryStore(databasePath);
  const goals = new GoalStore(databasePath);
  const releases = new ReleaseStore(databasePath);
  const audit = new AuditStore(databasePath);
  const notifications = new NotificationStore(databasePath);
  const slackOwner = new SlackStore(databasePath);
  const activity = activityLog(databasePath);
  let tokens: TokenStore | undefined;
  // The publish token that opened the pull request also reads whether it was merged. Without one, nothing is asked.
  const publishToken = () => {
    tokens ??= new TokenStore(databasePath, { secretKey: parseSecretKey(process.env.FACTORY_SECRET_KEY) });
    return tokens.read("github_publish");
  };
  const publisher = () => {
    const token = publishToken();
    if (!token) {
      return null;
    }
    const pulls = new PullRequestClient(token);
    return {
      ...githubReleases({ token }),
      deleteMergedBranch: (owner: string, name: string, number: number) =>
        pulls.deleteMergedBranch({ provider: "github", owner, name }, number),
      tryMerge: (
        owner: string,
        name: string,
        pull: { number: number; headSha: string; title: string; allowNoChecks?: boolean; allowedFailures?: string[] },
        stillWanted: () => boolean,
      ) => pulls.tryMerge({ provider: "github", owner, name }, pull, stillWanted),
    };
  };
  const lead = createLeadRound(databasePath, {
    secretKey: parseSecretKey(process.env.FACTORY_SECRET_KEY),
    client: () => {
      const token = publishToken();

      return token ? new PullRequestClient(token) : null;
    },
  });
  const leadRound = async () => {
    try {
      await lead.run();
    } catch {
      console.error("The lead agent's round failed");
    }
  };
  const chat = createSlackChat(databasePath, {
    secretKey: parseSecretKey(process.env.FACTORY_SECRET_KEY),
    origin: process.env.FACTORY_PUBLIC_ORIGIN,
  });
  const chatRound = async () => {
    try {
      await chat.run();
    } catch {
      console.error("The Slack chat's round failed");
    }
  };
  const releaseWatch = createReleaseRound(databasePath, { secretKey: parseSecretKey(process.env.FACTORY_SECRET_KEY) });
  const releaseWatchRound = async () => {
    try {
      await releaseWatch.run();
    } catch {
      console.error("The release watch's round failed");
    }
  };
  const checker = mergeChecker ?? publisher;
  let checking = false;
  let round = 0;
  const checkMerges = async () => {
    if (checking) {
      return;
    }

    checking = true;

    try {
      const current = checker();

      if (current) {
        await markMergedDependencies(jobs, current, { everything: round++ % fullCheckEvery === 0 });
      }
    } catch {
      console.error("Merge check maintenance failed");
    } finally {
      checking = false;
    }
  };
  let merging = false;
  const unstable = new Map<string, number>();
  const mergeRound = async () => {
    if (merging) {
      return;
    }

    merging = true;

    try {
      if (jobs.pendingMerges().length > 0) {
        await mergePendingPullRequests(jobs, checker(), {
          unstable,
          onOutcome: (item, outcome) => {
            const where = `pull request #${item.number} of ${item.owner}/${item.name}`;

            if (outcome.merged) {
              console.log(`[delivery] merged ${where}`);
              return;
            }

            console.log(`[delivery] did not merge ${where}: ${outcome.reason}`);
            audit.record({
              actor: "factory",
              action: "delivery.merge_gave_up",
              summary: `Did not merge pull request #${item.number} by itself: ${outcome.reason}`,
              jobId: item.jobId,
              repositoryId: item.repositoryId,
            });
          },
        });
      }
    } catch {
      console.error("Merging pull requests failed");
    } finally {
      merging = false;
    }
  };
  const close = () => {
    renewal?.close();
    lead.close();
    chat.close();
    releaseWatch.close();
    tokens?.close();
    notifications.close();
    slackOwner.close();
    goals.close();
    audit.close();
    activity.close();
    releases.close();
    repositories.close();
    storage.close();
    jobs.close();
    claims.close();
  };
  const sweep = () => {
    try {
      claims.recoverExpired();
    } catch {
      console.error("Expired claim maintenance failed");
    }

    try {
      for (const id of goals.startReadyPhases()) {
        console.log(`[goal] the phase before it is done, planning ${id}`);
      }
    } catch {
      console.error("Starting the next phase failed");
    }

    void checkMerges();
  };

  const tidy = () => {
    try {
      const trimmed = storage.pruneFinishedJobs();
      notifications.prune(Date.now());
      const compacted = storage.compactIfWasteful();
      storage.checkpoint();

      if (trimmed > 0 || compacted) {
        console.log(
          `[storage] trimmed ${trimmed} old job${trimmed === 1 ? "" : "s"}${compacted ? ", compacted the file" : ""}`,
        );
      }
    } catch {
      console.error("Storage maintenance failed");
    }
  };

  const failures = new Map<string, number>();
  let releasing = false;
  const releaseRound = async () => {
    if (releasing || repositories.autoReleasing().length === 0) {
      return;
    }

    releasing = true;

    try {
      for (const result of await releaseAutomatically({
        repositories,
        releases,
        audit,
        publisher: publisher(),
        failures,
      })) {
        console.log(
          result.outcome === "released"
            ? `[release] published v${result.version} automatically`
            : `[release] automatic release failed: ${result.error}`,
        );
      }
    } catch {
      console.error("Automatic release failed");
    } finally {
      releasing = false;
    }
  };

  // Off unless switched on in the environment. They go through the Slack chat's bot to its owner, so they wait for
  // that to be set up. Sending is a side task: it runs apart from the jobs, and a failure stays here.
  let notifying = false;
  let notifyState = "";
  const notifyRound = async () => {
    if (notifying) {
      return;
    }

    notifying = true;

    try {
      tokens ??= new TokenStore(databasePath, { secretKey: parseSecretKey(process.env.FACTORY_SECRET_KEY) });
      const token = tokens.read("slack_bot");
      const to = slackOwner.owner();
      const slack = readSlackConfig(process.env, token && to ? { token, to } : null);
      // Said once per change, not every few seconds.
      const state = slack.enabled ? `on ${slack.originProblem ?? ""}` : `off ${slack.problem ?? ""}`;

      if (state !== notifyState) {
        notifyState = state;

        if (slack.enabled) {
          console.log("[notify] Slack notifications are on");

          if (slack.originProblem) {
            console.error(`[notify] ${slack.originProblem}`);
          }
        } else if (slack.problem) {
          console.error(`[notify] Slack notifications stay off: ${slack.problem}`);
        }
      }

      await deliverDue(notifications, slack);
    } catch {
      console.error("Sending notifications failed");
    } finally {
      notifying = false;
    }
  };

  let notifyTimer: ReturnType<typeof setInterval> | undefined;
  let renewal: GithubRenewal | null | undefined;
  const renewGithub = async () => {
    try {
      if (renewal === undefined) {
        const secretKey = parseSecretKey(process.env.FACTORY_SECRET_KEY);
        renewal = secretKey
          ? new GithubRenewal(databasePath, {
              secretKey,
              clientId: process.env.FACTORY_GITHUB_CLIENT_ID,
              clientSecret: process.env.FACTORY_GITHUB_CLIENT_SECRET,
            })
          : null;
      }
      const result = await renewal?.renewIfDue();

      if (result === "renewed") {
        console.log("[github] renewed the saved sign-in");
      }
    } catch {
      console.error("Renewing the GitHub sign-in failed");
    }
  };

  let leadTimer: ReturnType<typeof setInterval>;
  let chatTimer: ReturnType<typeof setInterval>;
  let releaseWatchTimer: ReturnType<typeof setInterval>;
  let timer: ReturnType<typeof setInterval>;
  let renewTimer: ReturnType<typeof setInterval>;
  let mergeTimer: ReturnType<typeof setInterval>;
  let releaseTimer: ReturnType<typeof setInterval>;
  let tidyTimer: ReturnType<typeof setInterval>;
  let activityTimer: ReturnType<typeof setInterval>;
  const printActivity = () => {
    try {
      activity.poll();
    } catch {
      console.error("Activity logging failed");
    }
  };

  try {
    timer = setInterval(sweep, intervalMs);
    timer.unref();
    mergeTimer = setInterval(() => void mergeRound(), mergeEveryMs);
    mergeTimer.unref();
    leadTimer = setInterval(() => void leadRound(), leadEveryMs);
    leadTimer.unref();
    chatTimer = setInterval(() => void chatRound(), chatEveryMs);
    chatTimer.unref();
    releaseWatchTimer = setInterval(() => void releaseWatchRound(), releaseWatchEveryMs);
    releaseWatchTimer.unref();
    tidyTimer = setInterval(tidy, tidyEveryMs);
    tidyTimer.unref();
    releaseTimer = setInterval(() => void releaseRound(), releaseEveryMs);
    releaseTimer.unref();
    activityTimer = setInterval(printActivity, activityEveryMs);
    activityTimer.unref();

    // The Slack chat may be set up after the start, so it is the switch in the environment that starts the rounds.
    if (process.env.FACTORY_NOTIFY_SLACK_ENABLED === "true") {
      notifyTimer = setInterval(() => void notifyRound(), notifyEveryMs);
      notifyTimer.unref();
    }
    renewTimer = setInterval(() => void renewGithub(), renewEveryMs);
    renewTimer.unref();
  } catch (error) {
    close();
    throw error;
  }

  const maintenance: Maintenance = {
    databasePath,
    stop: () => {
      if (state[maintenanceKey] === maintenance) {
        delete state[maintenanceKey];
        clearInterval(timer);
        clearInterval(mergeTimer);
        clearInterval(leadTimer);
        clearInterval(chatTimer);
        clearInterval(releaseWatchTimer);
        clearInterval(tidyTimer);
        clearInterval(releaseTimer);
        clearInterval(activityTimer);
        clearInterval(notifyTimer);
        clearInterval(renewTimer);
        close();
      }
    },
  };
  state[maintenanceKey] = maintenance;
  sweep();
  tidy();
  void releaseRound();
  void renewGithub();
  return maintenance;
}
