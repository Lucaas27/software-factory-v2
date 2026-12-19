import { factoryCommit } from "../build-info.ts";
import { readTrustedOrigin } from "../notifications/slack.ts";
import { appChecklist, type ChecklistGithub } from "../releases/app-checklist.ts";
import { neverSent, postMessage, SlackApiError, type SlackFetch, socketUrl, updateMessage } from "../slack/client.ts";
import { handleSlack, type ProductionDeps, type SlackDeps } from "../slack/handle.ts";
import {
  briefMessage,
  designFailedMessage,
  doneMessage,
  itemMessage,
  lookMessage,
  noticeMessage,
  proposalMessage,
  replyMessage,
  restoreOfferMessage,
  type SlackText,
  settledMessage,
  storeOfferMessage,
} from "../slack/messages.ts";
import { SlackSocket, type SocketLike } from "../slack/socket.ts";
import { AppProductionStore } from "../storage/app-production.ts";
import { AppReleaseStore } from "../storage/app-releases.ts";
import { AuditStore } from "../storage/audit.ts";
import { DesignStore } from "../storage/designs.ts";
import { FactoryProcessStore } from "../storage/factory-processes.ts";
import { GoalStore } from "../storage/goals.ts";
import { JobStore } from "../storage/jobs.ts";
import { LeadStore } from "../storage/lead.ts";
import { ProductionWatchStore } from "../storage/production-watch.ts";
import { RepositoryStore } from "../storage/repositories.ts";
import { SettingsStore } from "../storage/settings.ts";
import { type SlackPosted, SlackStore } from "../storage/slack.ts";
import { StoreSubmissionStore } from "../storage/store-submissions.ts";
import { TokenStore } from "../storage/tokens.ts";
import { factoryInfo } from "./factory-info.ts";
import { approveProduct, githubProjects, type ProductProjects } from "./product-approval.ts";
import { githubChecklist, githubProduction, watchingChecklist } from "./production-actions.ts";

// The Slack chat's loop on the dashboard's server: keeps the connection open, sends the owner what waits for them and
// marks messages whose question has been dealt with. It does nothing until both tokens and the owner are saved.

const neverChanged = new Set([
  ...neverSent,
  "message_not_found",
  "cant_update_message",
  "channel_not_found",
  "edit_window_closed",
]);
const refused = (error: unknown, codes: Set<string>) => error instanceof SlackApiError && codes.has(error.code);

export type SlackChat = { run: () => Promise<void>; close: () => void };

export function createSlackChat(
  databasePath: string,
  options: {
    secretKey?: Buffer;
    origin?: string;
    fetcher?: SlackFetch;
    open?: (url: string) => SocketLike;
    // What approving a product does on GitHub. Tests answer for it.
    projects?: ProductProjects;
    // What the production buttons do on GitHub. Tests answer for it.
    production?: Pick<ProductionDeps, "baseline" | "dispatch">;
    // What the setup checklist reads on GitHub. Tests answer for it.
    checklist?: ChecklistGithub;
  },
): SlackChat {
  const fetcher = options.fetcher ?? fetch;
  const trusted = readTrustedOrigin(options.origin);
  const origin = "origin" in trusted ? trusted.origin : undefined;
  const slack = new SlackStore(databasePath);
  const tokens = new TokenStore(databasePath, { secretKey: options.secretKey });
  const jobs = new JobStore(databasePath);
  const lead = new LeadStore(databasePath, { secretKey: options.secretKey });
  const goals = new GoalStore(databasePath);
  const repositories = new RepositoryStore(databasePath);
  const settings = new SettingsStore(databasePath);
  const audit = new AuditStore(databasePath);
  const designs = new DesignStore(databasePath);
  const appReleases = new AppReleaseStore(databasePath);
  const appProduction = new AppProductionStore(databasePath);
  const watch = new ProductionWatchStore(databasePath);
  const submissions = new StoreSubmissionStore(databasePath);
  const processes = new FactoryProcessStore(databasePath);
  const startedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
  const projects = options.projects ?? githubProjects(tokens);
  const production = options.production ?? githubProduction(tokens);
  const checklist = options.checklist ?? githubChecklist(tokens);
  let socket: SlackSocket | null = null;
  let running = false;
  let closed = false;
  let said: string | null = null;
  // Kept apart: messages can go out while nothing can come back, and the other way round.
  const problems: { connection: string | null; sending: string | null } = { connection: null, sending: null };

  const report = (part: keyof typeof problems, found: string | null) => {
    if (closed) {
      return;
    }

    problems[part] = found;
    const problem = problems.connection ?? problems.sending;

    slack.setProblem(problem);

    // Once per problem, not once per round.
    if (problem !== said) {
      console.log(problem ? `[slack] the chat is not working: ${problem}` : "[slack] connected");
      said = problem;
    }
  };

  const log = (entry: Parameters<SlackDeps["log"]>[0]) => {
    try {
      audit.record(entry);
    } catch {
      console.error("[slack] could not write the audit log");
    }
  };
  const depsFor = (botToken: string): SlackDeps => ({
    slack,
    lead,
    jobs,
    goals,
    repositories,
    settings,
    production: { store: appProduction, ...production },
    submissions,
    info: () => factoryInfo({ commit: factoryCommit(), startedAt, worker: processes.worker() }),
    checklist: {
      apps: () => appReleases.appRepositories(),
      run: (repository) => appChecklist(repository, checklist, appProduction, watchingChecklist(tokens, watch)),
    },
    approveProduct: (goalId, plan) =>
      approveProduct(
        {
          goals,
          designs,
          repositories,
          lead,
          apps: appReleases,
          log,
          createRepository: projects.create,
          ...(projects.app ? { app: projects.app } : {}),
          commit: projects.commit,
        },
        goalId,
        plan,
      ),
    log,
    say: async (channel, text, thread) => {
      await postMessage(
        botToken,
        channel,
        { ...replyMessage(text), ...(thread ? { thread_ts: thread } : {}) },
        fetcher,
      );
    },
  });

  const onEnvelope = async (envelope: unknown) => {
    // Read for each event: the token may have been replaced since the connection opened.
    const botToken = tokens.read("slack_bot");

    if (!closed && botToken) {
      await handleSlack(depsFor(botToken), envelope);
    }
  };

  const round = async () => {
    const owner = slack.owner();
    const botToken = tokens.read("slack_bot");
    const appToken = tokens.read("slack_app");

    if (!owner || !botToken || !appToken) {
      socket?.stop();
      socket = null;
      return;
    }

    if (socket && socket.appToken !== appToken) {
      socket.stop();
      socket = null;
    }

    socket ??= new SlackSocket({
      appToken,
      url: (token) => socketUrl(token, fetcher),
      onEnvelope,
      onProblem: (problem) => report("connection", problem),
      ...(options.open ? { open: options.open } : {}),
    });
    await socket.ensure();

    try {
      for (const pending of slack.unposted()) {
        try {
          const message =
            pending.kind === "brief"
              ? briefMessage(pending, origin)
              : pending.kind === "look"
                ? lookMessage(pending, origin)
                : pending.kind === "design_failed"
                  ? designFailedMessage(pending, origin)
                  : pending.kind === "store"
                    ? storeOfferMessage(pending)
                    : pending.kind === "production"
                      ? pending.ref.endsWith(":restore")
                        ? restoreOfferMessage(pending)
                        : proposalMessage(pending)
                      : itemMessage(pending, origin);
          const sent = await postMessage(botToken, owner, message, fetcher);
          slack.posted({ kind: pending.kind, ref: pending.ref, ...sent });
        } catch (error) {
          if (!refused(error, neverSent)) {
            throw error;
          }

          // It still waits in the dashboard. Noted as dealt with here, so the ones behind it are sent.
          console.error(`[slack] Slack would not take a message: ${(error as SlackApiError).code}`);
          slack.posted({ kind: pending.kind, ref: pending.ref, channel: "unsent", ts: pending.ref });
          slack.closed("unsent", pending.ref);
        }
      }

      for (const notice of slack.notices()) {
        try {
          slack.told(notice.ref, await postMessage(botToken, owner, noticeMessage(notice, origin), fetcher));
        } catch (error) {
          if (!refused(error, neverSent)) {
            throw error;
          }

          console.error(`[slack] Slack would not take a message: ${(error as SlackApiError).code}`);
          slack.told(notice.ref, { channel: "unsent", ts: notice.ref });
        }
      }

      const change = async (message: SlackPosted, text: SlackText) => {
        try {
          await updateMessage(botToken, message, text, fetcher);
        } catch (error) {
          // A message that was deleted, or sent by an app since replaced, can never be changed.
          if (!refused(error, neverChanged)) {
            throw error;
          }
        }
      };

      // Before the settled ones, so a message whose job is done is changed once.
      for (const message of slack.finished()) {
        await change(message, doneMessage(slack.shown(message.kind, message.ref)!, origin));
        slack.shortened(message.channel, message.ts);
      }

      for (const message of slack.settled()) {
        const shown = slack.shown(message.kind, message.ref);
        await change(message, settledMessage(message.outcome, shown, origin));
        // A superseded design of a draft still links to its pages, so it is changed again when the goal ends.
        slack.closed(
          message.channel,
          message.ts,
          shown?.kind === "brief" && shown.draft && shown.designVersion !== null,
        );
      }

      report("sending", null);
    } catch (error) {
      report("sending", error instanceof SlackApiError ? error.code : "unexpected_error");
    }
  };

  return {
    run: async () => {
      if (running || closed) {
        return;
      }

      running = true;

      try {
        await round();
      } finally {
        running = false;
      }
    },
    close: () => {
      closed = true;
      socket?.stop();
      for (const store of [
        slack,
        tokens,
        jobs,
        lead,
        goals,
        repositories,
        settings,
        audit,
        designs,
        appReleases,
        appProduction,
        watch,
        submissions,
        processes,
      ]) {
        store.close();
      }
    },
  };
}
