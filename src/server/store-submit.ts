import { readStoreListing, type StoreListing } from "../releases/store-listing.ts";
import { productionNote, type SlackText } from "../slack/messages.ts";
import type { StoreSubmissionStore } from "../storage/store-submissions.ts";

// What happens after a release went live: the owner is offered Submit to Apple, or a new store build goes to Apple's
// review by itself. The offer's message is posted by the Slack loop from the stored offer; only the automatic send and
// the notices about a missing address or listing are posted from here.

type Repository = { id: string; owner: string; name: string; defaultBranch: string };

/** A release that has just been recorded. `ok` is true only when everything went well, the phone step included. */
export type FinishedRelease = {
  id: string;
  repositoryId: string;
  sha: string;
  version: string;
  proposedAt: string;
  tappedAt: string | null;
  kind: "update" | "build" | "none" | null;
  ok: boolean;
};

export type StoreSubmitDeps = {
  submissions: Pick<StoreSubmissionStore, "offer" | "startAuto" | "fail" | "latest" | "everApproved" | "noticed">;
  production: { production(repositoryId: string): { apiUrl: string | null } };
  goals: { launchFinishedBefore(repositoryId: string, before: string): boolean };
  repositories: { list(): Repository[] };
  github: { file(owner: string, name: string, path: string, commit: string): Promise<string> };
  dispatch(input: {
    owner: string;
    name: string;
    workflow: string;
    ref: string;
    inputs?: Record<string, string>;
  }): Promise<void>;
  /** Tells the owner. Throws when Slack does not take it. `ref` is given when a reply to the message should be understood. */
  post(message: SlackText, ref?: string): Promise<void>;
  now?: () => number;
};

// A rejected, cancelled or lost submission needs the owner again, and so does an offer nobody tapped: only a tap
// sends the first time. One that is still with Apple does not.
const needsOwner = new Set(["rejected", "cancelled", "failed", "offered"]);

export async function afterRelease(deps: StoreSubmitDeps, release: FinishedRelease): Promise<void> {
  if (!release.ok) {
    return;
  }

  const repository = deps.repositories.list().find((one) => one.id === release.repositoryId);

  // Apps that never ran the launch command are never sent, and neither is one released before its launch finished.
  if (!repository || !deps.goals.launchFinishedBefore(repository.id, release.proposedAt)) {
    return;
  }

  const latest = deps.submissions.latest(repository.id);
  const automatic = deps.submissions.everApproved(repository.id) && !(latest && needsOwner.has(latest.state));

  // An update release changes no store build, so it needs no review.
  if (automatic && release.kind !== "build") {
    return;
  }

  const apiUrl = deps.production.production(repository.id).apiUrl;
  let listing: Awaited<ReturnType<typeof readStoreListing>>;

  try {
    listing = await readStoreListing(deps.github, repository, release.sha);
  } catch (error) {
    console.error(
      `[store] could not read the listing of ${repository.owner}/${repository.name}: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    await deps.post(
      productionNote("The store listing could not be read.", [
        `Couldn't read the store listing for v${release.version}, so nothing was offered. It will be offered after the next release.`,
      ]),
    );

    return;
  }

  const missing = [
    ...(apiUrl ? [] : ["the API address of production"]),
    ...(listing ? [] : ["the store listing (apps/mobile/store.config.json)"]),
  ];

  if (missing.length > 0 || !apiUrl || !listing) {
    await deps.post(
      productionNote("The app cannot be sent to Apple yet.", [
        `${repository.name} v${release.version} is live, but I can't offer to send it to Apple: ${missing.join(" and ")} is missing.`,
      ]),
    );

    return;
  }

  // Apple refuses a build without screenshots, so there is nothing to offer yet.
  if (listing.screenshots === 0) {
    await deps.post(
      productionNote("The store listing has no screenshots.", [
        "The store listing has no screenshots yet, so nothing was offered.",
      ]),
    );

    return;
  }

  const at = new Date((deps.now ?? Date.now)()).toISOString();
  // Null from either call: a submission is already with Apple.
  const sent = automatic
    ? deps.submissions.startAuto(repository.id, release.id, release.sha, release.tappedAt ?? at, at)
    : deps.submissions.offer(
        repository.id,
        release.id,
        release.sha,
        at,
        JSON.stringify(listing satisfies StoreListing),
      );

  if (!sent) {
    const blocker = deps.submissions.latest(repository.id);
    const open = blocker?.version;

    // Once per blocking submission: every release meanwhile would say the same.
    if (blocker?.blockedNoticeAt) {
      return;
    }

    await deps.post(
      productionNote("The release was not sent to Apple.", [
        `v${release.version} was not sent to Apple: ${open ? `v${open}` : "an earlier version"} is still with Apple. The next release after Apple decides will be offered.`,
      ]),
    );

    // After the post, so a notice that failed is tried again.
    if (blocker) {
      deps.submissions.noticed(blocker.id, at);
    }

    return;
  }

  if (!automatic) {
    return;
  }

  try {
    await deps.dispatch({
      owner: repository.owner,
      name: repository.name,
      workflow: "store-review.yml",
      ref: repository.defaultBranch,
      inputs: { action: "submit", sha: release.sha, api_url: apiUrl, after: release.tappedAt ?? at },
    });
  } catch {
    deps.submissions.fail(sent.id, "The send to Apple could not be started.", at);
    await deps.post(
      productionNote("The new build was not sent to Apple.", [
        `${repository.name} v${release.version} has a new store build, but the send to Apple could not be started. The next release tries again.`,
      ]),
    );

    return;
  }

  await deps.post(
    productionNote("Sent to Apple's review.", [
      `Sent v${release.version}'s new build to Apple's review. I'll tell you when Apple decides.`,
    ]),
    `${sent.id}:sent`,
  );
}
