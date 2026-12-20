import { afterEach, expect, test } from "vitest";
import { ageRating, readStoreListing } from "../src/releases/store-listing.ts";
import { ActionsSecretError } from "../src/scm/github-secrets.ts";
import { createSlackChat } from "../src/server/slack-chat.ts";
import { afterRelease, type FinishedRelease } from "../src/server/store-submit.ts";
import { handleSlack, type SlackDeps } from "../src/slack/handle.ts";
import { settledMessage, storeOfferMessage } from "../src/slack/messages.ts";
import { AppProductionStore } from "../src/storage/app-production.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { openDatabase } from "../src/storage/database.ts";
import { SlackStore } from "../src/storage/slack.ts";
import { StoreSubmissionStore } from "../src/storage/store-submissions.ts";
import { TokenStore } from "../src/storage/tokens.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const owner = "U0OWNER";
const sha = (c: string) => c.repeat(40);
const at = "2026-12-18T10:00:00.000Z";
const later = "2026-12-18T12:00:00.000Z";
const stores: { close(): void }[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  cleanLead();
});

const config = (title = "Streaks", advisory: object = { contests: "NONE", gambling: false, kidsAgeBand: null }) =>
  JSON.stringify({
    configVersion: 0,
    apple: { info: { "en-US": { title, screenshots: { APP_IPHONE_67: ["a.png", "b.png"] } } }, advisory },
  });

function world(options: { apiUrl?: string | null; file?: string | Error; launched?: boolean } = {}) {
  const f = openLead();
  const apps = new AppReleaseStore(f.path);
  const production = new AppProductionStore(f.path);
  const slack = new SlackStore(f.path, { now: () => f.clock.now });
  const submissions = new StoreSubmissionStore(f.path);
  stores.push(apps, production, slack, submissions);
  slack.setOwner(owner);
  apps.markApp(f.repository.id);

  if (options.apiUrl !== null) {
    production.setAddresses(f.repository.id, { apiUrl: options.apiUrl ?? "https://api.shop.test" }, at);
  }

  const dispatched: { owner: string; name: string; workflow: string; ref: string; inputs?: Record<string, string> }[] =
    [];
  const posts: { text: string; blocks: unknown }[] = [];
  const refs: (string | undefined)[] = [];
  const state = {
    launched: options.launched ?? true,
    file: options.file ?? config(),
    dispatchFails: null as Error | null,
    reads: [] as string[],
  };
  const base = {
    submissions,
    production,
    goals: { launchFinishedBefore: () => state.launched },
    repositories: f.repositories,
    github: {
      file: async (_owner: string, _name: string, path: string, commit: string) => {
        state.reads.push(`${path}@${commit}`);
        if (state.file instanceof Error) throw state.file;
        return state.file;
      },
    },
    dispatch: async (input: (typeof dispatched)[number]) => {
      dispatched.push(input);
      if (state.dispatchFails) throw state.dispatchFails;
    },
    post: async (message: { text: string; blocks: unknown }, ref?: string) => {
      posts.push(message);
      refs.push(ref);
    },
    now: () => Date.parse(later),
  };
  const release = (over: Partial<FinishedRelease> = {}): FinishedRelease => ({
    id: `rel-${Math.random()}`,
    repositoryId: f.repository.id,
    sha: sha("1"),
    version: "1.2.0",
    proposedAt: at,
    tappedAt: "2026-12-18T11:00:00.000Z",
    kind: "none",
    ok: true,
    ...over,
  });
  const said: { channel: string; thread?: string; text: string }[] = [];
  const logged: string[] = [];
  const github = { fail: null as Error | null, baselineFails: false, whileReading: null as (() => void) | null };
  const deps: SlackDeps = {
    slack,
    lead: f.lead,
    jobs: f.jobs,
    goals: f.goals,
    repositories: f.repositories,
    settings: f.settings,
    approveProduct: async () => {
      throw new Error("not used");
    },
    log: (entry) => void logged.push(entry.summary),
    now: () => f.clock.now,
    say: async (channel, text, thread) => void said.push({ channel, text, ...(thread ? { thread } : {}) }),
    submissions,
    production: {
      store: production,
      baseline: async () => {
        github.whileReading?.();
        if (github.baselineFails) throw new ActionsSecretError("GitHub could not be reached. Try again.");
        return 7;
      },
      dispatch: async (input) => {
        dispatched.push(input);
        if (github.fail) throw github.fail;
      },
    },
  };
  let count = 0;
  const click = (action: string, value: string) =>
    handleSlack(deps, {
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: owner },
        channel: { id: "D1" },
        message: { ts: "1.1" },
        actions: [{ action_id: action, value, action_ts: `${++count}` }],
      },
    });
  const reply = (thread: string, text: string) =>
    handleSlack(deps, {
      type: "events_api",
      payload: {
        event_id: `e${++count}`,
        event: {
          type: "message",
          channel_type: "im",
          channel: "D1",
          user: owner,
          text,
          ts: `9.${count}`,
          thread_ts: thread,
        },
      },
    });
  const run = (over: Partial<FinishedRelease> = {}) => afterRelease(base, release(over));

  return {
    ...f,
    apps,
    production,
    slack,
    submissions,
    dispatched,
    posts,
    refs,
    state,
    run,
    deps,
    click,
    reply,
    said,
    logged,
    github,
    base,
  };
}

const text = (message: { blocks: unknown }) => JSON.stringify(message.blocks);
const offerOf = (w: ReturnType<typeof world>) => {
  const pending = w.slack.unposted().find((one) => one.kind === "store");
  return pending ? { pending, message: storeOfferMessage(pending) } : null;
};
const buttons = (message: { blocks: { type: string; elements?: unknown }[] }) =>
  message.blocks.flatMap((block) =>
    block.type === "actions" ? (block.elements as { action_id: string; value: string }[]) : [],
  );

test("a release before the launch goal finished does nothing", async () => {
  const w = world({ launched: false });
  await w.run();
  expect(w.submissions.latest(w.repository.id)).toBeNull();
  expect(w.posts).toEqual([]);
  expect(w.dispatched).toEqual([]);
  expect(w.state.reads).toEqual([]);
});

test("a release that did not go well does nothing", async () => {
  const w = world();
  await w.run({ ok: false });
  expect(w.submissions.latest(w.repository.id)).toBeNull();
});

test("the first good release after the launch offers, and the message shows what will be sent", async () => {
  const w = world({ file: config("Streaks", { contests: "INFREQUENT_OR_MILD", gambling: false }) });
  await w.run();
  expect(w.state.reads).toEqual([`apps/mobile/store.config.json@${sha("1")}`]);
  expect(w.submissions.latest(w.repository.id)).toMatchObject({ state: "offered", mode: "offered" });
  // Offered, not posted from here: the Slack loop posts it.
  expect(w.posts).toEqual([]);
  const { pending, message } = offerOf(w)!;
  expect(pending).toMatchObject({ kind: "store", title: "shop" });
  const shown = text(message);
  expect(shown).toContain("Name: Streaks");
  expect(shown).toContain("Age rating (about): 12+");
  expect(shown).toContain("contests: INFREQUENT_OR_MILD");
  expect(shown).toContain("Price: Free. For a paid app, set the price in App Store Connect before you tap.");
  expect(shown).toContain("Screenshots: 2");
  expect(shown).toContain("App Privacy");
  expect(shown).toContain("appstoreconnect.apple.com");
  expect(shown).toContain("apps/mobile/store/app-privacy.md");
  expect(buttons(message).map((button) => button.action_id)).toEqual(["submit_to_apple", "not_now_apple"]);
  expect(buttons(message).every((button) => button.value === pending.ref)).toBe(true);
});

test("the App Privacy step is only on the first offer", async () => {
  const w = world();
  await w.run();
  const first = w.submissions.latest(w.repository.id)!;
  await w.click("submit_to_apple", first.id);
  w.submissions.record(first.id, { step: "store", ok: true, state: "rejected" } as never, later);
  await w.run();
  const second = offerOf(w)!;
  expect(second.pending.ref).not.toBe(first.id);
  expect(text(second.message)).not.toContain("App Privacy");
});

test("the App Privacy step stays off after a rejection whose marker was read", async () => {
  const w = world();
  await w.run();
  const first = w.submissions.latest(w.repository.id)!;
  await w.click("submit_to_apple", first.id);
  // What the review follower does: a read marker moves the row, and the baseline moves past it.
  w.submissions.record(first.id, { step: "store", ok: true, state: "submitted" } as never, later);
  w.submissions.seen(first.id, later, 9, later);
  w.submissions.record(first.id, { step: "store", ok: true, state: "rejected" } as never, later);
  await w.run();
  const second = offerOf(w)!;
  expect(second.pending.ref).not.toBe(first.id);
  expect(text(second.message)).not.toContain("App Privacy");
});

test("after an approval, a build release sends by itself, with its tap time as after", async () => {
  const w = world();
  const approved = w.submissions.offer(w.repository.id, "r0", sha("0"), at)!;
  w.submissions.tap(approved.id, at, 1);
  w.submissions.record(approved.id, { step: "store", ok: true, state: "approved" } as never, at);
  await w.run({ kind: "build", tappedAt: "2026-12-18T11:00:00.000Z" });
  expect(w.dispatched).toEqual([
    {
      owner: "acme",
      name: "shop",
      workflow: "store-review.yml",
      ref: "main",
      inputs: { action: "submit", sha: sha("1"), api_url: "https://api.shop.test", after: "2026-12-18T11:00:00.000Z" },
    },
  ]);
  expect(w.submissions.latest(w.repository.id)).toMatchObject({
    state: "submitting",
    mode: "auto",
    afterTime: "2026-12-18T11:00:00.000Z",
  });
  expect(w.posts).toHaveLength(1);
  expect(text(w.posts[0]!)).toContain("Sent v1.2.0's new build to Apple's review. I'll tell you when Apple decides.");
});

test("the automatic send's message is posted under its submission, so a reply to it is understood", async () => {
  const w = world();
  approvedAlready(w);
  await w.run({ kind: "build" });
  const sent = w.submissions.latest(w.repository.id)!;
  expect(w.refs).toEqual([`${sent.id}:sent`]);
});

test("the automatic send is not blocked by the release that just finished, and then counts as a running step", async () => {
  const w = world();
  approvedAlready(w);
  w.production.markSetupStarting(w.repository.id, sha("s"), at);
  w.production.markSetup(w.repository.id, true);
  const proposed = w.production.propose({
    repositoryId: w.repository.id,
    goalId: "g1",
    sha: sha("1"),
    version: "1.2.0",
    notes: "",
    databaseChange: "none",
    at,
  })!;
  w.production.tap(proposed.id, at);
  expect(w.production.stepRunning(w.repository.id)).toBe(true);
  w.production.finish(proposed.id, { ok: true, kind: "build", deployed: true } as never, later);
  expect(w.production.stepRunning(w.repository.id)).toBe(false);

  await w.run({ kind: "build" });
  expect(w.dispatched).toHaveLength(1);
  expect(w.production.stepRunning(w.repository.id)).toBe(true);
});

test("a reply to the automatic send's message gets the answer for a message that only lets the owner know", async () => {
  const w = world();
  approvedAlready(w);
  await w.run({ kind: "build" });
  const sent = w.submissions.latest(w.repository.id)!;
  w.slack.noted({ kind: "store", ref: w.refs[0]!, channel: "D1", ts: "6.6" });
  expect(w.refs[0]).toBe(`${sent.id}:sent`);
  await w.reply("6.6", "change the name");
  expect(w.said.at(-1)?.text).toContain("nothing to answer");
  expect(w.goals.list({ repositoryId: w.repository.id })).toEqual([]);
});

test("a release tapped while a Submit tap reads the baseline wins: the Submit changes nothing and says why", async () => {
  const w = world();
  await w.run();
  const id = w.submissions.latest(w.repository.id)!.id;
  w.production.markSetupStarting(w.repository.id, sha("s"), at);
  w.production.markSetup(w.repository.id, true);
  const release = w.production.propose({
    repositoryId: w.repository.id,
    goalId: "g1",
    sha: sha("2"),
    version: "1.3.0",
    notes: "",
    databaseChange: "none",
    at,
  })!;
  w.github.whileReading = () => void w.production.tap(release.id, at);
  await w.click("submit_to_apple", id);

  expect(w.said[0]?.text).toContain("Another production step or App Store check is still running for shop");
  expect(w.dispatched).toEqual([]);
  expect(w.submissions.get(id)).toMatchObject({ state: "offered", dispatchedAt: null });
  expect(w.submissions.tap(id, at, 1)).toBe(false);
});

test("a failed automatic dispatch ends the submission and tells the owner", async () => {
  const w = world();
  const approved = w.submissions.offer(w.repository.id, "r0", sha("0"), at)!;
  w.submissions.tap(approved.id, at, 1);
  w.submissions.record(approved.id, { step: "store", ok: true, state: "approved" } as never, at);
  w.state.dispatchFails = new Error("boom");
  await w.run({ kind: "build" });
  expect(w.submissions.latest(w.repository.id)).toMatchObject({ state: "failed" });
  expect(text(w.posts[0]!)).toContain("could not be started");
});

test("after an approval, an update release does nothing", async () => {
  const w = world();
  const approved = w.submissions.offer(w.repository.id, "r0", sha("0"), at)!;
  w.submissions.tap(approved.id, at, 1);
  w.submissions.record(approved.id, { step: "store", ok: true, state: "approved" } as never, at);
  await w.run({ kind: "update" });
  await w.run({ kind: "none" });
  expect(w.dispatched).toEqual([]);
  expect(w.posts).toEqual([]);
  expect(w.submissions.latest(w.repository.id)?.id).toBe(approved.id);
});

test("after a rejection, any good release offers again", async () => {
  const w = world();
  const first = w.submissions.offer(w.repository.id, "r0", sha("0"), at)!;
  w.submissions.tap(first.id, at, 1);
  w.submissions.record(first.id, { step: "store", ok: true, state: "rejected" } as never, at);
  await w.run({ kind: "update" });
  expect(w.submissions.latest(w.repository.id)).toMatchObject({ state: "offered" });
  expect(w.dispatched).toEqual([]);
});

test("an untapped offer is replaced by a new offer, never sent without a tap", async () => {
  const w = world();
  const approved = w.submissions.offer(w.repository.id, "r0", sha("0"), at)!;
  w.submissions.tap(approved.id, at, 1);
  w.submissions.record(approved.id, { step: "store", ok: true, state: "approved" } as never, at);
  const rejected = w.submissions.offer(w.repository.id, "r1", sha("1"), at)!;
  w.submissions.tap(rejected.id, at, 1);
  w.submissions.record(rejected.id, { step: "store", ok: true, state: "rejected" } as never, at);
  const untapped = w.submissions.offer(w.repository.id, "r2", sha("2"), at)!;
  await w.run({ kind: "build" });
  expect(w.dispatched).toEqual([]);
  expect(w.submissions.get(untapped.id)?.state).toBe("declined");
  expect(w.submissions.latest(w.repository.id)).toMatchObject({ state: "offered", mode: "offered" });
});

test("approved, then an untapped offer after a failed send: a build release offers again and sends nothing", async () => {
  const w = world();
  const approved = w.submissions.offer(w.repository.id, "r0", sha("0"), at)!;
  w.submissions.tap(approved.id, at, 1);
  w.submissions.record(approved.id, { step: "store", ok: true, state: "approved" } as never, at);
  w.submissions.offer(w.repository.id, "r1", sha("1"), at);
  await w.run({ kind: "build" });
  expect(w.dispatched).toEqual([]);
  expect(w.submissions.latest(w.repository.id)).toMatchObject({ state: "offered", mode: "offered" });
});

test("a listing that cannot be read is said once, and nothing is offered", async () => {
  const w = world({ file: new Error("GitHub answered 502 when reading a file.") });
  await w.run();
  expect(w.submissions.latest(w.repository.id)).toBeNull();
  expect(w.posts).toHaveLength(1);
  expect(text(w.posts[0]!)).toContain(
    "Couldn't read the store listing for v1.2.0, so nothing was offered. It will be offered after the next release.",
  );
});

test("a reply with a blank first line still gets a title, and an empty reply makes no goal", async () => {
  const w = world();
  await w.run();
  const id = w.submissions.latest(w.repository.id)!.id;
  w.slack.posted({ kind: "store", ref: id, channel: "D1", ts: "5.5" });
  await w.reply("5.5", "\n\nCall it Streaks Pro");
  expect(w.goals.list({ repositoryId: w.repository.id })[0]?.title).toBe("Store listing: Call it Streaks Pro");
});

test("while a submission is with Apple, nothing new is offered or sent", async () => {
  const w = world();
  await w.run();
  await w.click("submit_to_apple", w.submissions.latest(w.repository.id)!.id);
  const open = w.submissions.latest(w.repository.id)!;
  w.dispatched.length = 0;
  await w.run({ kind: "build" });
  expect(w.submissions.latest(w.repository.id)?.id).toBe(open.id);
  expect(w.dispatched).toEqual([]);
});

test("a missing API address or listing is said once and nothing is offered", async () => {
  const noApi = world({ apiUrl: null });
  await noApi.run();
  expect(noApi.submissions.latest(noApi.repository.id)).toBeNull();
  expect(noApi.posts).toHaveLength(1);
  expect(text(noApi.posts[0]!)).toContain("the API address of production");
  cleanLead();
  const noFile = world({ file: new Error("GitHub answered 404 when reading a file.") });
  await noFile.run();
  expect(noFile.submissions.latest(noFile.repository.id)).toBeNull();
  expect(text(noFile.posts[0]!)).toContain("store listing");
  cleanLead();
  const invalid = world({ file: "{ not json" });
  await invalid.run();
  expect(text(invalid.posts[0]!)).toContain("store listing");
});

test("Submit to Apple starts one run, with the newest comment as the baseline", async () => {
  const w = world();
  await w.run();
  const id = w.submissions.latest(w.repository.id)!.id;
  await w.click("submit_to_apple", id);
  expect(w.said[0]?.text).toBe("Sending to Apple. I'll tell you when it's in review.");
  expect(w.dispatched).toEqual([
    {
      owner: "acme",
      name: "shop",
      workflow: "store-review.yml",
      ref: "main",
      inputs: { action: "submit", sha: sha("1"), api_url: "https://api.shop.test", after: "" },
    },
  ]);
  expect(w.submissions.get(id)).toMatchObject({ state: "submitting", commentAfter: 7 });
});

test("a double tap dispatches once", async () => {
  const w = world();
  await w.run();
  const id = w.submissions.latest(w.repository.id)!.id;
  await w.click("submit_to_apple", id);
  await w.click("submit_to_apple", id);
  expect(w.dispatched).toHaveLength(1);
  expect(w.said[1]?.text).toContain("already being sent to Apple");
});

test("a tap while a production step is running is refused and changes nothing", async () => {
  const w = world();
  await w.run();
  const id = w.submissions.latest(w.repository.id)!.id;
  const release = w.production.propose({
    repositoryId: w.repository.id,
    goalId: "g1",
    sha: sha("2"),
    version: "1.3.0",
    notes: "",
    databaseChange: "none",
    at,
  })!;
  w.production.markSetup(w.repository.id, true);
  w.production.tap(release.id, at);
  await w.click("submit_to_apple", id);
  expect(w.said[0]?.text).toContain("Another production step or App Store check is still running for shop");
  expect(w.dispatched).toEqual([]);
  expect(w.submissions.get(id)?.state).toBe("offered");
});

test("a failed dispatch leaves the offer tappable and posted again", async () => {
  const w = world();
  await w.run();
  const id = w.submissions.latest(w.repository.id)!.id;
  w.slack.posted({ kind: "store", ref: id, channel: "D1", ts: "5.5" });
  w.slack.closed("D1", "5.5");
  w.github.fail = new ActionsSecretError("GitHub could not be reached. Try again.");
  await w.click("submit_to_apple", id);
  expect(w.said[0]?.text).toContain("That didn't work, so the send to Apple was not started.");
  expect(w.said[0]?.text).toContain("tap Submit to Apple again");
  expect(w.submissions.get(id)).toMatchObject({ state: "offered", dispatchedAt: null });
  // Its message was changed to "sending", so it is forgotten and posted again with its buttons.
  expect(w.slack.unposted().some((pending) => pending.kind === "store" && pending.ref === id)).toBe(true);
  w.github.fail = null;
  await w.click("submit_to_apple", id);
  expect(w.submissions.get(id)?.state).toBe("submitting");
});

test("a tap that fails while the settle loop is stripping the buttons still brings the buttons back", async () => {
  const w = world();
  await w.run();
  const id = w.submissions.latest(w.repository.id)!.id;
  w.slack.posted({ kind: "store", ref: id, channel: "D1", ts: "5.5" });
  w.submissions.tap(id, at, 1);
  // The loop has read the settled message and is changing it in Slack...
  const [settled] = w.slack.settled();
  expect(settled?.ref).toBe(id);
  // ...when the tap's workflow fails to start and the offer is put back...
  w.submissions.untap(id);
  // ...and only then does the loop record that the message is closed.
  w.slack.closed(settled!.channel, settled!.ts);
  expect(w.slack.unposted().some((pending) => pending.kind === "store" && pending.ref === id)).toBe(true);
});

test("Not now declines the offer, once", async () => {
  const w = world();
  await w.run();
  const id = w.submissions.latest(w.repository.id)?.id ?? "";
  await w.click("not_now_apple", id);
  expect(w.submissions.get(id)?.state).toBe("declined");
  expect(w.said[0]?.text).toBe("Fine. I'll offer again after the next release.");
  await w.click("not_now_apple", id);
  expect(w.said[1]?.text).toContain("already dealt with");
  expect(w.dispatched).toEqual([]);
});

test("the offer is pending while offered, and settles once it is not", async () => {
  const w = world();
  await w.run();
  const id = w.submissions.latest(w.repository.id)!.id;
  w.slack.posted({ kind: "store", ref: id, channel: "D1", ts: "5.5" });
  expect(w.slack.unposted().some((pending) => pending.kind === "store")).toBe(false);
  expect(w.slack.settled()).toEqual([]);
  await w.click("submit_to_apple", id);
  const [settled] = w.slack.settled();
  expect(settled).toMatchObject({ kind: "store", ref: id, outcome: "This was tapped, and the result follows." });
  const shown = w.slack.shown("store", id)!;
  expect(shown.question).toContain("Streaks");
  expect(buttons(settledMessage(settled!.outcome, shown))).toEqual([]);
});

test("a reply to the offer creates a goal", async () => {
  const w = world();
  await w.run();
  const id = w.submissions.latest(w.repository.id)!.id;
  w.slack.posted({ kind: "store", ref: id, channel: "D1", ts: "5.5" });
  await w.reply("5.5", "Call it Streaks Pro\nand make the rating 4+");
  expect(w.said[0]?.text).toBe("I've set a goal to change that. I'll offer Submit again after its release.");
  const [goal] = w.goals.list({ repositoryId: w.repository.id });
  expect(goal).toMatchObject({
    title: "Store listing: Call it Streaks Pro",
    description: "Call it Streaks Pro\nand make the rating 4+",
  });
});

test("a reply to an offer that went to Apple is answered with nothing to answer", async () => {
  const w = world();
  await w.run();
  const id = w.submissions.latest(w.repository.id)!.id;
  w.slack.posted({ kind: "store", ref: id, channel: "D1", ts: "5.5" });
  await w.click("submit_to_apple", id);
  await w.reply("5.5", "change the name");
  expect(w.said.at(-1)?.text).toContain("nothing to answer");
  expect(w.goals.list({ repositoryId: w.repository.id })).toEqual([]);
});

test("a listing name with markup is shown as plain text and cut", async () => {
  const w = world({
    file: config(`<b>Streaks</b> <!channel> ${"x".repeat(200)}`, {
      profanityOrCrudeHumor: `FREQ<b>${"y".repeat(200)}`,
    }),
  });
  await w.run();
  const message = offerOf(w)!.message;

  for (const block of message.blocks) {
    if (block.type === "section") {
      // Only the verbatim link blocks are markup.
      if (block.text.type === "mrkdwn") expect(block.text.verbatim).toBe(true);
      else expect(block.text.type).toBe("plain_text");
    }
  }

  const name = (message.blocks[1] as { text: { text: string } }).text.text;
  expect(name).toContain("<b>Streaks</b> <!channel>");
  expect(name.length).toBeLessThanOrEqual("Name: ".length + 120);
  expect(message.text).toBe("An app is ready to submit to Apple.");
});

test("the Slack loop posts the offer once", async () => {
  const w = world();
  await w.run();
  const secretKey = Buffer.alloc(32, 7);
  const tokens = new TokenStore(w.path, { secretKey });
  stores.push(tokens);
  tokens.set("slack_bot", "xoxb-test-value");
  tokens.set("slack_app", "xapp-test-value");
  const posted: string[] = [];
  const chat = createSlackChat(w.path, {
    secretKey,
    open: () => ({ send: () => {}, close: () => {}, addEventListener: () => {} }),
    fetcher: async (url, init) => {
      if (url.endsWith("chat.postMessage")) posted.push(String(init.body));
      return Response.json({ ok: true, url: "wss://example.test/link", channel: "D1", ts: "1.1" });
    },
  });
  stores.push({ close: () => chat.close() });
  await chat.run();
  await chat.run();
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain("Submit to Apple");
  expect(posted[0]).toContain('"action_id":"submit_to_apple"');
  expect(posted[0]).not.toContain("xoxb");
});

test("the age rating comes from one table: the strongest answer wins, and the lowest answers raise nothing", () => {
  expect(ageRating({ contests: "NONE", gambling: false, kidsAgeBand: null, ageRatingOverride: "NONE" })).toEqual({
    rating: "4+",
    raisedBy: [],
  });
  expect(ageRating({ contests: "INFREQUENT_OR_MILD" }).rating).toBe("12+");
  expect(ageRating({ contests: "INFREQUENT_OR_MILD", violenceRealistic: "FREQUENT_OR_INTENSE" })).toEqual({
    rating: "17+",
    raisedBy: ["contests: INFREQUENT_OR_MILD", "violenceRealistic: FREQUENT_OR_INTENSE"],
  });
  expect(ageRating({ gambling: true }).rating).toBe("18+");
  expect(ageRating({ somethingNew: "YES" }).rating).toBe("12+");
});

test("readStoreListing returns null for a file that is missing, invalid or without a title", async () => {
  const github = (body: string) => ({ file: async () => body });
  const repo = { owner: "acme", name: "shop" };
  expect(await readStoreListing(github(config("Streaks")), repo, sha("1"))).toEqual({
    name: "Streaks",
    rating: "4+",
    raisedBy: [],
    screenshots: 2,
  });
  expect(await readStoreListing(github("[]"), repo, sha("1"))).toBeNull();
  expect(await readStoreListing(github(config("  ")), repo, sha("1"))).toBeNull();
});

test("launchFinishedBefore: a done launch goal counts once its last job finished before the time", () => {
  const w = world();
  const goal = w.goals.create({
    repositoryId: w.repository.id,
    title: "First App Store launch",
    description: "d",
    provider: "claude",
    storeLaunch: true,
  });
  const db = openDatabase(w.path);
  stores.push({ close: () => db.close() });
  db.prepare("UPDATE goals SET state = 'approved' WHERE id = ?").run(goal.id);
  expect(w.goals.launchFinishedBefore(w.repository.id, later)).toBe(false);
  const { job } = w.jobs.create({
    repositoryId: w.repository.id,
    title: "t",
    description: "",
    provider: "claude",
    workerId: null,
  });
  db.prepare("UPDATE jobs SET state = 'done', goal_id = ? WHERE id = ?").run(goal.id, job.id);
  db.prepare(
    "INSERT INTO job_events (job_id, sequence, type, data, created_at) VALUES (?, 9000, 'state_changed', ?, ?)",
  ).run(job.id, JSON.stringify({ to: "done" }), "2026-12-18T11:00:00.000Z");
  expect(w.goals.launchFinishedBefore(w.repository.id, later)).toBe(true);
  expect(w.goals.launchFinishedBefore(w.repository.id, "2026-12-18T10:59:00.000Z")).toBe(false);
  expect(w.goals.launchFinishedBefore("11111111-1111-4111-8111-111111111111", later)).toBe(false);
});

const approvedAlready = (w: ReturnType<typeof world>) => {
  const first = w.submissions.offer(w.repository.id, "r0", sha("0"), at)!;
  w.submissions.tap(first.id, at, 1);
  w.submissions.record(first.id, { step: "store", ok: true, state: "approved" } as never, at);
};

test("an offer Slack refuses is set aside and not posted again on later rounds", async () => {
  const w = world();
  await w.run();
  const secretKey = Buffer.alloc(32, 7);
  const tokens = new TokenStore(w.path, { secretKey });
  stores.push(tokens);
  tokens.set("slack_bot", "xoxb-test-value");
  tokens.set("slack_app", "xapp-test-value");
  let attempts = 0;
  const chat = createSlackChat(w.path, {
    secretKey,
    open: () => ({ send: () => {}, close: () => {}, addEventListener: () => {} }),
    fetcher: async (url) => {
      if (url.endsWith("chat.postMessage")) {
        attempts += 1;
        return Response.json({ ok: false, error: "msg_too_long" });
      }
      return Response.json({ ok: true, url: "wss://example.test/link" });
    },
  });
  stores.push({ close: () => chat.close() });
  await chat.run();
  await chat.run();
  await chat.run();
  expect(attempts).toBe(1);
});

test("a build release while a submission is with Apple says it was not sent, and names the open version", async () => {
  const w = world();
  approvedAlready(w);
  const open = w.submissions.startAuto(w.repository.id, "r1", sha("1"), at, at)!;
  w.submissions.record(open.id, { step: "store", ok: true, state: "in_review", version: "1.1.0" } as never, at);
  await w.run({ kind: "build", version: "1.2.0" });

  expect(w.dispatched).toEqual([]);
  expect(w.posts).toHaveLength(1);
  expect(text(w.posts[0]!)).toContain(
    "v1.2.0 was not sent to Apple: v1.1.0 is still with Apple. The next release after Apple decides will be offered.",
  );
});

test("the cannot-be-sent notice is posted once per blocking submission, and a new blocker gets its own", async () => {
  const w = world();
  approvedAlready(w);
  const open = w.submissions.startAuto(w.repository.id, "r1", sha("1"), at, at)!;
  w.submissions.record(open.id, { step: "store", ok: true, state: "in_review", version: "1.1.0" } as never, at);
  await w.run({ kind: "build", version: "1.2.0" });
  await w.run({ kind: "build", version: "1.2.1" });
  expect(w.posts).toHaveLength(1);
  expect(w.submissions.get(open.id)?.blockedNoticeAt).not.toBeNull();

  // Apple decides, the next send is blocked by another submission: that one is told about again.
  w.submissions.record(open.id, { step: "store", ok: true, state: "approved" } as never, at);
  const next = w.submissions.startAuto(w.repository.id, "r2", sha("2"), at, at)!;
  w.submissions.record(next.id, { step: "store", ok: true, state: "in_review", version: "1.2.1" } as never, at);
  await w.run({ kind: "build", version: "1.3.0" });
  expect(w.posts).toHaveLength(2);
});

test("a notice that Slack would not take is tried again on the next release", async () => {
  const w = world();
  const open = w.submissions.offer(w.repository.id, "r1", sha("1"), at)!;
  w.submissions.tap(open.id, at, 1);
  const post = w.base.post;
  w.base.post = async () => {
    throw new Error("slack down");
  };
  await expect(w.run({ version: "1.3.0" })).rejects.toThrow("slack down");
  w.base.post = post;
  await w.run({ version: "1.3.1" });
  expect(w.posts).toHaveLength(1);
});

test("an offer that is blocked by an open submission says so too, and without a version says an earlier one", async () => {
  const w = world();
  const open = w.submissions.offer(w.repository.id, "r1", sha("1"), at)!;
  w.submissions.tap(open.id, at, 1);
  await w.run({ version: "1.3.0" });

  expect(w.posts).toHaveLength(1);
  expect(text(w.posts[0]!)).toContain(
    "v1.3.0 was not sent to Apple: an earlier version is still with Apple. The next release after Apple decides will be offered.",
  );
});

test("the listing is read from the UK key, or the older US one", async () => {
  for (const locale of ["en-GB", "en-US"]) {
    const file = JSON.stringify({
      configVersion: 0,
      apple: { info: { [locale]: { title: "Streaks", screenshots: { APP_IPHONE_67: ["a.png"] } } }, advisory: {} },
    });
    const w = world({ file });
    await w.run();
    expect(offerOf(w)).toBeDefined();
    expect(text(offerOf(w)!.message)).toContain("Name: Streaks");
  }
});

test("a listing with no screenshots offers nothing and says so", async () => {
  const none = JSON.stringify({
    configVersion: 0,
    apple: { info: { "en-US": { title: "Streaks", screenshots: { APP_IPHONE_67: [] } } }, advisory: {} },
  });
  const w = world({ file: none });
  await w.run();
  expect(w.submissions.latest(w.repository.id)).toBeNull();
  expect(w.posts).toHaveLength(1);
  expect(text(w.posts[0]!)).toContain("The store listing has no screenshots yet, so nothing was offered.");

  const auto = world({ file: none });
  approvedAlready(auto);
  await auto.run({ kind: "build" });
  expect(auto.dispatched).toEqual([]);
  expect(text(auto.posts[0]!)).toContain("no screenshots yet");
});

test("a Submit tap sends only builds after the release's tap when it carried a build, and any build otherwise", async () => {
  for (const kind of ["build", "update"] as const) {
    const w = world();
    const release = w.production.propose({
      repositoryId: w.repository.id,
      goalId: "g1",
      sha: sha("1"),
      version: "1.2.0",
      notes: "",
      databaseChange: "none",
      at,
    })!;
    w.production.tap(release.id, "2026-12-18T10:30:00.000Z");
    w.production.finish(release.id, { ok: true, kind }, later);
    const offer = w.submissions.offer(w.repository.id, release.id, sha("1"), later, "{}")!;
    await w.click("submit_to_apple", offer.id);

    expect(w.dispatched[0]?.inputs?.after).toBe(kind === "build" ? "2026-12-18T10:30:00.000Z" : "");
    cleanLead();
  }
});
