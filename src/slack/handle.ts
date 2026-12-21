import { z } from "zod";
import { ProviderError } from "../delivery/provider-error.ts";
import { NEW_PROJECT_ID } from "../goals/new-project.ts";
import { type GoalPlan, ProductApprovalError, productProblem } from "../goals/plan.ts";
import type { ChecklistItem } from "../releases/app-checklist.ts";
import { CommitError } from "../scm/github-commit.ts";
import { RepositoryCreationError, RepositoryNameTakenError } from "../scm/github-create.ts";
import { ActionsSecretError } from "../scm/github-secrets.ts";
import { type FactoryInfo, infoLine } from "../server/factory-info.ts";
import type { Approved } from "../server/product-approval.ts";
import type { AppProductionStore } from "../storage/app-production.ts";
import type { AuditRecord } from "../storage/audit.ts";
import { GoalNotFoundError, GoalStateError, type GoalStore } from "../storage/goals.ts";
import type { JobStore } from "../storage/jobs.ts";
import type { LeadStore } from "../storage/lead.ts";
import type { RepositoryStore } from "../storage/repositories.ts";
import type { SettingsStore } from "../storage/settings.ts";
import { lookGoal, type SlackStore } from "../storage/slack.ts";
import type { StoreSubmissionStore } from "../storage/store-submissions.ts";

// What the owner does in Slack, carried out. Only the saved owner is obeyed, only in a direct message with the app,
// and each event once.

/** What the production buttons use: the store, and the two GitHub calls, made with the owner's sign-in token. */
export type ProductionDeps = {
  store: Pick<
    AppProductionStore,
    | "get"
    | "production"
    | "tap"
    | "untap"
    | "decline"
    | "stepRunning"
    | "markSetupStarting"
    | "cancelSetup"
    | "startRestore"
    | "cancelRestore"
  >;
  /** The highest comment id on a commit now (0 when none), read when a step is tapped. Throws when GitHub cannot be read. */
  baseline(target: { owner: string; name: string; sha: string }): Promise<number>;
  dispatch(input: {
    owner: string;
    name: string;
    workflow: string;
    ref: string;
    inputs?: Record<string, string>;
  }): Promise<void>;
};

export type SlackDeps = {
  slack: SlackStore;
  lead: Pick<LeadStore, "item" | "allow" | "reply" | "settings" | "setSettings" | "standDown" | "waiting">;
  jobs: Pick<JobStore, "activity" | "answer" | "question">;
  goals: Pick<GoalStore, "addFix" | "create" | "hasOpenStoreLaunch" | "latestPlan" | "lookedRight" | "say" | "summary">;
  repositories: Pick<RepositoryStore, "list" | "isApp" | "hasPhoneApp">;
  settings: Pick<SettingsStore, "get">;
  /** Without it the production buttons say they are not available. */
  production?: ProductionDeps;
  /** The offers to send an app to Apple's review. With it and `production`, the Submit buttons work. */
  submissions?: Pick<StoreSubmissionStore, "get" | "tap" | "untap" | "decline" | "linkFix">;
  /** What `status <app>` reads: the app repositories, and each one's setup checklist checked against GitHub. */
  checklist?: {
    apps(): { id: string; owner: string; name: string; defaultBranch: string }[];
    run(repository: { id: string; owner: string; name: string; defaultBranch: string }): Promise<ChecklistItem[]>;
  };
  /** The one approval of a product, shared with the dashboard. */
  approveProduct(goalId: string, plan: GoalPlan): Promise<Approved>;
  log(entry: AuditRecord): void;
  /** Which commit the dashboard and the worker run, for `status`. */
  info?: () => FactoryInfo;
  now?: () => number;
  /** Writes to the owner, in the thread of `thread` when given. */
  say(channel: string, text: string, thread?: string): Promise<void>;
};

const messageEvent = z.object({
  type: z.literal("events_api"),
  payload: z.object({
    event_id: z.string(),
    event: z.object({
      type: z.literal("message"),
      channel_type: z.literal("im"),
      channel: z.string(),
      user: z.string(),
      text: z.string(),
      ts: z.string(),
      thread_ts: z.string().optional(),
      subtype: z.undefined().optional(),
      bot_id: z.undefined().optional(),
    }),
  }),
});
const clickEvent = z.object({
  type: z.literal("interactive"),
  payload: z.object({
    type: z.literal("block_actions"),
    user: z.object({ id: z.string() }),
    channel: z.object({ id: z.string() }),
    message: z.object({ ts: z.string() }),
    actions: z.tuple([
      z.object({
        action_id: z.enum([
          "allow",
          "approve_brief",
          "looks_right",
          "release",
          "not_yet",
          "set_up_production",
          "restore_database",
          "submit_to_apple",
          "not_now_apple",
        ]),
        value: z.string(),
        action_ts: z.string(),
      }),
    ]),
  }),
});

/** What a person typed, without Slack's escaping of it. */
export function typed(text: string): string {
  return text
    .replace(/<((?:https?|mailto):[^|>]+)(?:\|[^>]*)?>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

const already = "This was already dealt with, so nothing was changed.";
const howToProduct =
  "Write: product new: what it should do and look like\nI'll send you a design to approve.\n\n" +
  "Or, for a repository you have: product <repository>: what it should do and look like\n" +
  "I'll send you a brief and the goals to approve.";
// How long a design usually takes, for the owner to know when to look again.
const designMinutes = 20;
const help =
  "Reply in the thread of a message from me to answer it.\n\nOutside a thread:\n" +
  "• status: what is running and what waits for you\n• status <app>: what an app still needs before production\n• pause: stop the lead agent\n• resume: start it again\n" +
  "• product new: what you want: I design a new product, for you to approve\n" +
  "• product <repository>: what you want: I write a brief and the goals, for you to approve\n" +
  "• launch <app>: I plan the app's first App Store launch, for you to approve";

const howToLaunch = "Write: launch <app>\nI'll send you a plan for the app's first App Store launch to approve.";
const noAgent = "No agent is switched on. Switch one on in the dashboard's Settings first.";

function product(deps: SlackDeps, text: string): string {
  const asked = /^product\s+([^\s:]+)\s*:\s*([\s\S]+)$/i.exec(text);

  if (!asked) {
    return howToProduct;
  }

  const [, name, description] = asked;
  const provider = deps.settings.get().enabledProviders[0];
  const title = description.split("\n")[0].trim().slice(0, 120);
  const named = name.toLowerCase();

  // Before the repositories: a repository called new is still reached as owner/new.
  if (named === "new") {
    if (!provider) {
      return noAgent;
    }

    deps.goals.create({
      repositoryId: NEW_PROJECT_ID,
      title,
      description: description.trim(),
      provider,
      product: true,
      design: "new",
    });
    deps.log({ action: "goal.created", summary: `Started designing a new product from Slack: ${title}` });

    return `Designing ${title}. I'll message you when it's ready, usually in about ${designMinutes} minutes.`;
  }

  const all = deps.repositories.list();
  const matching = all.filter(
    (repository) =>
      repository.name.toLowerCase() === named || `${repository.owner}/${repository.name}`.toLowerCase() === named,
  );

  if (matching.length !== 1) {
    const names = all.map((repository) => `• ${repository.owner}/${repository.name}`).join("\n");

    return `I ${matching.length ? "know more than one" : "don't know a"} repository called that. Use one of these:\n${names}`;
  }

  const [repository] = matching;

  if (!provider) {
    return noAgent;
  }

  // Designed only when the repository has screens: the planner decides, and a plan without a design is a brief.
  deps.goals.create({
    repositoryId: repository.id,
    title,
    description: description.trim(),
    provider,
    product: true,
    design: "existing",
  });
  deps.log({ action: "goal.created", summary: `Set a product goal from Slack: ${title}`, repositoryId: repository.id });

  return `Working on the brief for ${repository.owner}/${repository.name}. I'll send it here for you to approve.`;
}

function launch(deps: SlackDeps, text: string): string {
  const asked = /^launch\s+(\S+)$/i.exec(text);

  if (!asked) {
    return howToLaunch;
  }

  const named = asked[1].toLowerCase();
  const all = deps.repositories.list();
  const matching = all.filter(
    (repository) =>
      repository.name.toLowerCase() === named || `${repository.owner}/${repository.name}`.toLowerCase() === named,
  );

  if (matching.length !== 1) {
    const names = all.map((repository) => `• ${repository.owner}/${repository.name}`).join("\n");

    return `I ${matching.length ? "know more than one" : "don't know a"} repository called that. Use one of these:\n${names}`;
  }

  const [repository] = matching;
  const name = `${repository.owner}/${repository.name}`;

  if (!deps.repositories.isApp(repository.id)) {
    return "Only apps made from the app template can go to the App Store.";
  }

  if (!deps.repositories.hasPhoneApp(repository.id)) {
    return `${name} has no phone app, so there is nothing to launch in the App Store.`;
  }

  if (deps.goals.hasOpenStoreLaunch(repository.id)) {
    return `The App Store launch of ${name} is not finished yet.`;
  }

  const provider = deps.settings.get().enabledProviders[0];

  if (!provider) {
    return noAgent;
  }

  deps.goals.create({
    repositoryId: repository.id,
    title: "First App Store launch",
    description: `Prepare ${name} for its first App Store launch.`,
    provider,
    product: false,
    storeLaunch: true,
  });
  deps.log({
    action: "goal.created",
    summary: `Set an App Store launch goal from Slack: ${name}`,
    repositoryId: repository.id,
  });

  return `Planning the App Store launch of ${name}. I'll send you the plan to approve.`;
}

/** One envelope from Slack's socket. Anything that is not the owner talking to the app is ignored. */
export async function handleSlack(deps: SlackDeps, envelope: unknown): Promise<void> {
  const owner = deps.slack.owner();

  if (!owner) {
    return;
  }

  const click = clickEvent.safeParse(envelope);

  if (click.success) {
    const { user, channel, message, actions } = click.data.payload;
    const [{ action_id, value, action_ts }] = actions;

    if (user.id === owner && deps.slack.first(`click:${value}:${action_ts}`)) {
      await deps.say(
        channel.id,
        action_id === "allow"
          ? await attempt(() => allow(deps, value))
          : action_id === "looks_right"
            ? await attempt(() => looksRight(deps, value))
            : action_id === "approve_brief"
              ? await approveBrief(deps, value)
              : action_id === "submit_to_apple" || action_id === "not_now_apple"
                ? await storeAction(deps, action_id, value)
                : await productionAction(deps, action_id, value),
        message.ts,
      );
    }

    return;
  }

  const received = messageEvent.safeParse(envelope);

  if (!received.success) {
    return;
  }

  const { event_id, event } = received.data.payload;
  const text = typed(event.text);

  if (event.user !== owner || !text || !deps.slack.first(event_id)) {
    return;
  }

  if (event.thread_ts) {
    const thread = event.thread_ts;
    await deps.say(event.channel, await attempt(() => answer(deps, event.channel, thread, text)), thread);
    return;
  }

  await deps.say(event.channel, await attempt(() => command(deps, text)));
}

/** An event is handled once, so what goes wrong with it is said rather than tried again. */
async function attempt(act: () => string | Promise<string>): Promise<string> {
  try {
    return await act();
  } catch {
    return "That didn't work, so nothing was changed. Open the dashboard and try it there.";
  }
}

function allow(deps: SlackDeps, id: string): string {
  const item = deps.lead.waiting().find((open) => open.id === id);

  if (!item) {
    return already;
  }

  deps.lead.allow(id);
  deps.log({
    action: "lead.allowed",
    summary: `Allowed from Slack what the lead agent asked about: ${item.title}`,
    repositoryId: item.repositoryId,
    ...("jobId" in item.subject ? { jobId: item.subject.jobId } : {}),
  });

  return "Allowed. It carries on from here.";
}

/** The owner's look at goal 1: the next goal starts. Any look message of the goal counts, once. */
function looksRight(deps: SlackDeps, ref: string): string {
  const goalId = lookGoal(ref);

  if (!deps.goals.lookedRight(goalId, (deps.now ?? Date.now)())) {
    return already;
  }

  deps.log({ action: "goal.looked_right", summary: "Said from Slack that goal 1 looks right" });

  return "Thanks. The next goal starts now.";
}

// What approving can meet on the way, said as it is: each is in words for the owner and never holds a token.
const sayable = [RepositoryCreationError, RepositoryNameTakenError, CommitError, ProviderError, GoalStateError];

/** Approving waits for GitHub, so unlike the other actions it is awaited. */
async function approveBrief(deps: SlackDeps, ref: string): Promise<string> {
  try {
    const goalId = deps.slack.briefGoal(ref, true);
    const stored = goalId ? deps.goals.latestPlan(goalId) : null;

    if (!goalId || !stored || stored.id !== Number.parseInt(ref, 10)) {
      return already;
    }
    if (productProblem(stored.plan)) {
      return "This one has no brief to approve. Open the dashboard, or reply here to have it written again.";
    }
    const { goalIds, repository, designBranch, app } = await deps.approveProduct(goalId, stored.plan);
    const goals = `${goalIds.length} goals; the first is being planned now.`;

    if (repository && app) {
      // Typed into App Store Connect before the first phone build; the warning is only there when staging did not start.
      return [
        `Approved. Created ${repository.owner}/${repository.name} with the app template and the design in design/. ${goals}`,
        `Before the first phone build, create these in App Store Connect: the name "${app.displayName}", and the bundle IDs ${app.bundleId} (production) and ${app.stagingBundleId} (staging).`,
        app.expoProject
          ? `Created the Expo project for the phone app on the Expo account ${app.expoProject.owner}. The first status message may report a failure until setup finishes.`
          : `${app.expoWarning ? `The factory could not create the Expo project: ${app.expoWarning} ` : ""}Before the first phone build, create the Expo project for the app (run \`npx eas-cli init\` in the new repository, or create it on expo.dev) and put its project ID and Expo account in apps/mobile/app.config.ts. The first status message may report a failure until setup finishes.`,
        ...(app.warning ? [`Warning: the staging setup did not start. ${app.warning}`] : []),
        ...(app.signingWarning
          ? [
              `Warning: the iOS signing setup did not start. ${app.signingWarning} Start "Set up iOS signing" from the Actions tab of ${repository.owner}/${repository.name} on GitHub.`,
            ]
          : []),
      ].join("\n");
    }

    return repository
      ? `Approved. Created ${repository.owner}/${repository.name} with the design in design/. ${goals}`
      : designBranch
        ? `Approved. The design is in design/ on ${designBranch}, the default branch. ${goals}`
        : `Approved. ${goals}`;
  } catch (error) {
    // These already say what to do next, such as replying to have the design made again.
    if (error instanceof ProductApprovalError) {
      return error.message;
    }

    return sayable.some((kind) => error instanceof kind)
      ? `That didn't work, so it was not approved. ${(error as Error).message}`
      : "That didn't work, so nothing was changed. Open the dashboard and try it there.";
  }
}

const notStarted = (what: string, error: unknown, dispatching = false) =>
  // Only the sentences written for the owner are repeated; anything else may hold more than they should see.
  `That didn't work, so ${what} was not started. ${error instanceof ActionsSecretError ? `${error.message} ` : ""}${
    // GitHub can start a run and still not answer in time, so a second tap could start a second one.
    dispatching && error instanceof ActionsSecretError && error.message.includes("could not be reached")
      ? "A run may already have started, so check GitHub before tapping again. "
      : ""
  }`;

/**
 * The production buttons. Each one changes the stored state first, in one guarded statement, so a second tap starts
 * nothing, and then starts the workflow. When GitHub does not start it, the state is put back for another tap.
 */
async function productionAction(deps: SlackDeps, action: string, id: string): Promise<string> {
  const production = deps.production;
  const release = production?.store.get(id);

  if (!production) {
    return "Production is not available here. Open the dashboard.";
  }
  if (!release) {
    return already;
  }

  const repository = deps.repositories.list().find((one) => one.id === release.repositoryId);

  if (!repository) {
    return "I can't find that app's repository any more, so nothing was changed.";
  }

  const where = { owner: repository.owner, name: repository.name };
  const at = new Date((deps.now ?? Date.now)()).toISOString();
  const app = `${repository.name} v${release.version}`;
  // A refused tap is either already dealt with, or held back by another step still running for this app.
  const busyOr = (repositoryId: string, offered: "proposed" | "offered") => {
    const now = production.store.get(id);
    const waiting = offered === "proposed" ? now?.state === "proposed" : now?.restoreState === "offered";

    return waiting && production.store.stepRunning(repositoryId)
      ? `Another production step or App Store check is still running for ${repository.name}. Try again in a few minutes.`
      : already;
  };
  const entry = (what: string, summary: string) =>
    deps.log({ action: `production.${what}`, summary, repositoryId: repository.id });

  try {
    if (action === "not_yet") {
      if (release.state !== "proposed") {
        return already;
      }

      production.store.decline(id);
      entry("declined", `Said not yet to releasing ${app} to production from Slack`);

      return "Fine. I'll propose again after the next goal.";
    }

    if (action === "release") {
      if (production.store.production(repository.id).setupState !== "done") {
        return "Production is not set up yet. Tap Set up production first.";
      }
      if (!production.store.tap(id, at)) {
        return busyOr(release.repositoryId, "proposed");
      }

      try {
        await production.dispatch({
          ...where,
          workflow: "release.yml",
          ref: repository.defaultBranch,
          inputs: { sha: release.sha, version: release.version },
        });
      } catch (error) {
        production.store.untap(id);
        entry("release_failed", `Could not start the release of ${app} from Slack`);

        return `${notStarted("the release", error, true)}The proposal is still there: tap Release again.`;
      }

      entry("release_started", `Started the release of ${app} to production from Slack`);

      return `Releasing v${release.version}. I'll tell you how it went.`;
    }

    if (action === "set_up_production") {
      if (release.state !== "proposed") {
        return already;
      }

      if (production.store.production(repository.id).setupState === "done") {
        return "Production is already set up.";
      }

      // Setup deploys the proposal's own commit, which has passed staging, and posts its marker on it.
      const marker = release.sha;
      // Without it an earlier try's marker on the same commit would be read as this run's result.
      const after = await production.baseline({ ...where, sha: marker });

      if (!production.store.markSetupStarting(repository.id, marker, at, after)) {
        return "Production setup has already started.";
      }

      try {
        await production.dispatch({
          ...where,
          workflow: "setup-production.yml",
          ref: repository.defaultBranch,
          inputs: { marker_sha: marker },
        });
      } catch (error) {
        production.store.cancelSetup(repository.id, marker);
        entry("setup_failed", `Could not start production setup for ${repository.name} from Slack`);

        return `${notStarted("production setup", error, true)}Tap Set up production again.`;
      }

      entry("setup_started", `Started production setup for ${repository.name} from Slack`);

      return "Setting up production. I'll post the release again when it's ready.";
    }

    // The bookmark and commit come only from the release's own marker, never from the click.
    if (release.restoreState !== "offered") {
      return already;
    }

    const after = await production.baseline({ ...where, sha: release.sha });
    const restore = production.store.startRestore(id, at, after);

    if (!restore) {
      return busyOr(release.repositoryId, "offered");
    }

    try {
      await production.dispatch({
        ...where,
        workflow: "restore-database.yml",
        ref: repository.defaultBranch,
        inputs: { bookmark: restore.bookmark, sha: restore.sha },
      });
    } catch (error) {
      production.store.cancelRestore(id);
      entry("restore_failed", `Could not start the database restore for ${app} from Slack`);

      return `${notStarted("the restore", error, true)}Tap Restore database again.`;
    }

    entry("restore_started", `Started the database restore for ${app} from Slack`);

    return "Restoring the database. I'll tell you how it went.";
  } catch (error) {
    // Reading the newest commit failed, or the store did: nothing was recorded.
    return `${notStarted(action === "set_up_production" ? "production setup" : "that", error)}Tap the button again.`;
  }
}

/**
 * The buttons of a Submit offer. Like the production buttons, the stored state changes first in one guarded statement,
 * so a second tap starts nothing, and the workflow is started after. The offer is put back when GitHub does not start it.
 */
async function storeAction(deps: SlackDeps, action: "submit_to_apple" | "not_now_apple", id: string): Promise<string> {
  const production = deps.production;
  const submissions = deps.submissions;

  if (!production || !submissions) {
    return "Sending to Apple is not available here. Open the dashboard.";
  }

  const offer = submissions.get(id);
  const repository = offer ? deps.repositories.list().find((one) => one.id === offer.repositoryId) : undefined;

  if (!offer) {
    return already;
  }
  if (!repository) {
    return "I can't find that app's repository any more, so nothing was changed.";
  }

  const entry = (what: string, summary: string) =>
    deps.log({ action: `store.${what}`, summary, repositoryId: repository.id });

  try {
    if (action === "not_now_apple") {
      if (offer.state !== "offered") {
        return already;
      }

      submissions.decline(id, new Date((deps.now ?? Date.now)()).toISOString());
      entry("declined", `Said not now to sending ${repository.name} to Apple from Slack`);

      return "Fine. I'll offer again after the next release.";
    }

    if (offer.state !== "offered") {
      return ["submitting", "waiting_for_build", "in_review"].includes(offer.state)
        ? `${repository.name} is already being sent to Apple. I'll tell you how it goes.`
        : already;
    }
    if (production.store.stepRunning(repository.id)) {
      return `Another production step or App Store check is still running for ${repository.name}. Try again in a few minutes.`;
    }

    const apiUrl = production.store.production(repository.id).apiUrl;

    if (!apiUrl) {
      return `I don't know the API address of ${repository.name} yet, so nothing was sent. Release it once more, then tap again.`;
    }

    const where = { owner: repository.owner, name: repository.name };
    const after = await production.baseline({ ...where, sha: offer.sha });
    const at = new Date((deps.now ?? Date.now)()).toISOString();
    // A build release's own new build is the one to send, so an older one is never taken.
    const released = production.store.get(offer.releaseId);
    const sendAfter = released?.kind === "build" ? (released.tappedAt ?? "") : "";

    if (!submissions.tap(id, at, after)) {
      // A release or restore may have been tapped while the baseline was read.
      if (production.store.stepRunning(repository.id)) {
        return `Another production step or App Store check is still running for ${repository.name}. Try again in a few minutes.`;
      }

      return `${repository.name} is already being sent to Apple, or this offer was replaced. Nothing was changed.`;
    }

    try {
      await production.dispatch({
        ...where,
        workflow: "store-review.yml",
        ref: repository.defaultBranch,
        inputs: { action: "submit", sha: offer.sha, api_url: apiUrl, after: sendAfter },
      });
    } catch (error) {
      submissions.untap(id);
      entry("submit_failed", `Could not start the send of ${repository.name} to Apple from Slack`);

      return `${notStarted("the send to Apple", error, true)}The offer is still there: tap Submit to Apple again.`;
    }

    entry("submit_started", `Started sending ${repository.name} to Apple's review from Slack`);

    return "Sending to Apple. I'll tell you when it's in review.";
  } catch (error) {
    // Reading the newest comment failed, or the store did: nothing was recorded.
    return `${notStarted("the send to Apple", error)}Tap the button again.`;
  }
}

const inDashboard = "This asks for a secret, and I don't take those from Slack. Open the dashboard to give it.";

function answer(deps: SlackDeps, channel: string, thread: string, text: string): string {
  const about = deps.slack.at(channel, thread);

  if (!about) {
    return "I don't know what this thread is about. Write status to see what waits for you.";
  }

  const words = text.slice(0, 4_000);

  if (about.kind === "notice") {
    return "That one was only to let you know, so there is nothing to answer. Write status to see what waits for you.";
  }

  if (about.kind === "production") {
    return "This is answered with the buttons on it. Tap Release or Not yet, or Set up production first if that is what it offers.";
  }

  if (about.kind === "store") {
    // A ref is the submission's id. Messages of later kinds (a rejection) add a suffix after a colon and their own rule.
    const [id = "", suffix] = about.ref.split(":");

    const nothing =
      "That one was only to let you know, so there is nothing to answer. Write status to see what waits for you.";

    // Only a rejection and an offer turn a reply into a goal.
    if (suffix !== undefined && suffix !== "rejected") {
      return nothing;
    }

    const offer = deps.submissions?.get(id);

    if (suffix === "rejected") {
      const reason = words
        .split("\n")
        .map((line) => line.trim())
        .find(Boolean);

      if (offer?.state !== "rejected") {
        return nothing;
      }

      if (!reason) {
        return "Tell me in words what to change, so I can set a goal for it.";
      }

      const provider = deps.settings.get().enabledProviders[0];

      if (!provider) {
        return noAgent;
      }

      // A goal made from this rejection that is still going takes the place of a second one. A reply to a goal's own
      // thread has no path for a goal like this, so the answer points at it.
      const earlier = offer.fixGoalId ? deps.goals.summary(offer.fixGoalId) : null;

      if (offer.fixGoalId && earlier && earlier.progress !== "done" && earlier.progress !== "cancelled") {
        return `A fix for this rejection is already under way: goal ${offer.fixGoalId}`;
      }

      const fix = deps.goals.create({
        repositoryId: offer.repositoryId,
        title: `Fix for Apple's review: ${reason.slice(0, 100)}`,
        description: `${words}\n\nApple rejected ${offer.version ? `v${offer.version}` : "the build"}.`,
        provider,
      });
      deps.submissions?.linkFix(offer.id, fix.id);
      deps.log({
        action: "goal.created",
        summary: "Set a goal from Slack to fix what Apple's review rejected",
        repositoryId: offer.repositoryId,
      });

      return "I've set a goal to change that. I'll offer Submit again after its release.";
    }

    // Sent to Apple, or over, is too late to change by a goal; a declined offer still can be.
    if (!offer || !["offered", "declined"].includes(offer.state)) {
      return nothing;
    }

    const firstLine = words
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean);

    if (!firstLine) {
      return "Tell me in words what to change about the listing, such as the name or the age rating.";
    }

    const provider = deps.settings.get().enabledProviders[0];

    if (!provider) {
      return noAgent;
    }

    deps.goals.create({
      repositoryId: offer.repositoryId,
      title: `Store listing: ${firstLine.slice(0, 100)}`,
      description: words,
      provider,
    });
    deps.log({
      action: "goal.created",
      summary: "Set a goal from Slack to change the store listing",
      repositoryId: offer.repositoryId,
    });

    return "I've set a goal to change that. I'll offer Submit again after its release.";
  }

  if (about.kind === "brief") {
    const goalId = deps.slack.briefGoal(about.ref, false);

    if (!goalId) {
      return already;
    }

    deps.goals.say(goalId, words);
    deps.log({ action: "goal.message", summary: "Replied to a product brief from Slack" });

    return "Sent to the planner. The new brief will arrive here.";
  }

  if (about.kind === "design_failed") {
    const goalId = deps.slack.failedDesignGoal(about.ref);

    if (!goalId) {
      return already;
    }

    deps.goals.say(goalId, words);
    deps.log({ action: "goal.message", summary: "Asked from Slack for a failed design to be tried again" });

    return "Sent to the planner. The design will arrive here.";
  }

  if (about.kind === "look") {
    let fix: { repositoryId: string };

    try {
      fix = deps.goals.addFix(lookGoal(about.ref), words, (deps.now ?? Date.now)());
    } catch (error) {
      // Looked at already, or gone: a reply then changes nothing.
      if (error instanceof GoalStateError || error instanceof GoalNotFoundError) {
        return already;
      }
      throw error;
    }

    deps.log({
      action: "goal.created",
      summary: "Set a goal from Slack to fix what differs from the design",
      repositoryId: fix.repositoryId,
    });

    return "I've set a goal to fix that. I'll ask again when it's done.";
  }

  if (about.kind === "question") {
    const open = deps.slack.questionJob(about.ref);

    if (!open) {
      return already;
    }
    if (open.secrets) {
      return inDashboard;
    }

    deps.jobs.answer(open.jobId, words);
    deps.log({ action: "job.answered", summary: "Answered an agent's question from Slack", jobId: open.jobId });

    return "Sent to the agent.";
  }

  const item = deps.lead.waiting().find((open) => open.id === about.ref);

  if (!item) {
    return already;
  }
  if (item.secrets) {
    return inDashboard;
  }
  // A reply to an agent's question is that agent's answer, so it must still be the question the message showed.
  if (item.kind === "question" && !deps.slack.stillAsks(item.id)) {
    return already;
  }

  deps.lead.reply(item.id, words);
  deps.log({
    action: "lead.replied",
    summary: `Replied from Slack to the lead agent about: ${item.title}`,
    repositoryId: item.repositoryId,
    ...("jobId" in item.subject ? { jobId: item.subject.jobId } : {}),
  });

  return item.kind === "question" ? "Sent to the agent." : "Sent to the lead.";
}

async function command(deps: SlackDeps, text: string): Promise<string> {
  const word = text.toLowerCase();

  const app = /^status\s+(\S.*)$/i.exec(text)?.[1];

  if (app !== undefined) {
    return appStatus(deps, app.trim());
  }

  if (/^product\b/.test(word)) {
    return product(deps, text);
  }

  if (/^launch\b/.test(word)) {
    return launch(deps, text);
  }

  if (word === "pause" || word === "resume") {
    const paused = word === "pause";
    deps.lead.setSettings({ paused });
    deps.lead.standDown();
    deps.log({ action: "lead.paused", summary: `${paused ? "Paused" : "Resumed"} the lead agent from Slack` });

    return paused ? "The lead agent is paused. Write resume to start it again." : "The lead agent is running again.";
  }

  if (word === "status") {
    const waiting = deps.lead.waiting();
    const head = `The lead agent is ${deps.lead.settings().paused ? "paused" : "on"}. ${waiting.length} waiting for you.`;

    return [
      head,
      ...waiting.slice(0, 15).map((item) => `• ${numbered(item.jobNumber, item.title)}`),
      "",
      ...activity(deps),
      ...(deps.info ? ["", infoLine(deps.info())] : []),
    ].join("\n");
  }

  return help;
}

const stateWords = { done: "Done", owner: "Needs you", factory: "Factory", failed: "Failed" } as const;

/** What an app still needs before production. The app is matched by repository name, ignoring capitals. */
async function appStatus(deps: SlackDeps, wanted: string): Promise<string> {
  if (!deps.checklist) {
    return "The setup checklist is not available here. Open the dashboard instead.";
  }

  const apps = deps.checklist.apps();
  const app = apps.find((repository) => repository.name.toLowerCase() === wanted.toLowerCase());

  if (!app) {
    return apps.length === 0
      ? `I don't know an app called ${plainTitle(wanted)}. No repository was started from the app template yet.`
      : `I don't know an app called ${plainTitle(wanted)}. The apps are:\n${apps.map((repository) => `• ${repository.name}`).join("\n")}`;
  }

  const items = await deps.checklist.run(app);

  return [
    `${app.name}: what it still needs before production`,
    ...items.map(
      (entry) =>
        `• ${stateWords[entry.state]}: ${entry.item}${entry.detail ? ` (${plainTitle(entry.detail, 400)})` : ""}`,
    ),
  ].join("\n");
}

function activity(deps: SlackDeps): string[] {
  const { running, queued } = deps.jobs.activity();
  const now = (deps.now ?? Date.now)();

  return [
    running.length ? `${running.length} running:` : "Nothing is running.",
    ...running
      .slice(0, 15)
      .map(
        (job) => `• ${numbered(job.number, job.title)} (${Math.max(0, Math.floor((now - job.since) / 60_000))} min)`,
      ),
    ...(queued ? [`${queued} queued.`] : []),
  ];
}

const numbered = (number: number | null, title: string) =>
  `${number === null ? "" : `#${number} `}${plainTitle(title)}`;

// Titles can come from an issue someone else wrote; these are the characters Slack reads as markup.
const plainTitle = (title: string, max = 120) => title.replace(/[<>&]/g, " ").slice(0, max);
