import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test } from "vitest";
import { githubCommits } from "../src/releases/commits.ts";
import { followStoreReviews, type StoreReviewDeps } from "../src/server/store-review.ts";
import { handleSlack, type SlackDeps } from "../src/slack/handle.ts";
import { AppProductionStore } from "../src/storage/app-production.ts";
import { SlackStore } from "../src/storage/slack.ts";
import { StoreSubmissionStore } from "../src/storage/store-submissions.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const owner = "U0OWNER";
const hour = 3_600_000;
const t0 = Date.parse("2026-12-18T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const sha = "a".repeat(40);
const stores: { close(): void }[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  cleanLead();
});

const marker = (body: object) => `<!-- factory-production ${JSON.stringify({ step: "store", ok: true, ...body })} -->`;
const bot = (id: number, body: string) => ({ id, author: "github-actions[bot]", bot: true, body });

function world() {
  const f = openLead();
  const submissions = new StoreSubmissionStore(f.path);
  const slack = new SlackStore(f.path, { now: () => clock.now });
  stores.push(submissions, slack);
  slack.setOwner(owner);
  const clock = { now: t0 };
  const comments: ReturnType<typeof bot>[] = [];
  const posts: { text: string; ref: string }[] = [];
  const dispatched: { workflow: string; inputs?: Record<string, string>; baseline: number }[] = [];
  const state = {
    dispatchFails: false,
    postFails: false,
    stepRunning: false,
    apiUrl: "https://api.shop.test" as string | null,
  };
  const deps: StoreReviewDeps = {
    submissions,
    production: { production: () => ({ apiUrl: state.apiUrl }), stepRunning: () => state.stepRunning },
    repositories: f.repositories,
    github: { comments: async () => comments },
    dispatch: async (input) => {
      // The baseline must already have moved when the workflow starts.
      dispatched.push({
        workflow: input.workflow,
        ...(input.inputs ? { inputs: input.inputs } : {}),
        baseline: submissions.get(current.id)?.commentAfter ?? -1,
      });
      if (state.dispatchFails) throw new Error("GitHub answered 502.");
    },
    post: async (message, ref) => {
      if (state.postFails) throw new Error("slack down");
      posts.push({ text: message.text, ref });
    },
    now: () => clock.now,
  };
  const current = { id: "" };
  /** A submission that was sent now, with the given state reached. */
  const start = (over: { auto?: boolean } = {}) => {
    const one = over.auto
      ? submissions.startAuto(f.repository.id, "rel-1", sha, iso(t0 - hour), iso(t0))
      : (() => {
          const offer = submissions.offer(f.repository.id, "rel-1", sha, iso(t0));
          if (offer) submissions.tap(offer.id, iso(t0), 5);
          return offer;
        })();
    if (!one) throw new Error("no submission");
    current.id = one.id;
    return one.id;
  };
  const run = () => followStoreReviews(deps);
  const after = (ms: number) => {
    clock.now = t0 + ms;
  };
  const row = () => submissions.get(current.id);
  return { f, submissions, slack, comments, posts, dispatched, state, deps, start, run, after, row, clock, current };
}

test("a submitted marker tells the owner once and sets the next check an hour on", async () => {
  const w = world();
  const id = w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0", appId: "123" })));
  w.after(5 * 60_000);
  await w.run();
  await w.run();

  expect(w.posts.map((p) => p.text)).toEqual(["Apple has v1.0.0 for review."]);
  expect(w.posts[0]?.ref).toBe(`${id}:submitted`);
  expect(w.row()).toMatchObject({
    state: "in_review",
    version: "1.0.0",
    appId: "123",
    nextCheckAt: iso(t0 + 65 * 60_000),
  });
});

test("a restart with the same stored state posts nothing again", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "approved", version: "1.0.0" })));
  await w.run();
  expect(w.posts).toHaveLength(1);
  // A restart: the database is closed and a new store opens the same file.
  w.submissions.close();
  stores.splice(stores.indexOf(w.submissions), 1);
  const reopened = new StoreSubmissionStore(w.f.path);
  stores.push(reopened);
  w.posts.length = 0;
  await followStoreReviews({ ...w.deps, submissions: reopened });
  expect(w.posts).toEqual([]);
  expect(w.dispatched).toEqual([]);
  expect(reopened.get(w.current.id)?.state).toBe("approved");
});

test("a marker from before the baseline is never read", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(5, marker({ state: "approved", version: "1.0.0" })));
  await w.run();

  expect(w.posts).toEqual([]);
  expect(w.row()?.state).toBe("submitting");
});

test("an in review marker posts nothing and moves the next check an hour on", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0", appId: "9" })));
  await w.run();
  w.after(hour);
  w.posts.length = 0;
  w.comments.push(bot(7, marker({ state: "in_review", version: "1.0.0" })));
  await w.run();

  expect(w.posts).toEqual([]);
  expect(w.row()).toMatchObject({ state: "in_review", nextCheckAt: iso(t0 + 2 * hour), commentAfter: 7 });
});

test("approved, rejected and cancelled each post their words with the link", async () => {
  const words = {
    approved: "Apple approved v1.0.0. It is going live on the App Store now.",
    rejected:
      "Apple rejected v1.0.0. Apple's reason is in App Store Connect. Reply here with what to change and I'll set a goal.",
    cancelled: "v1.0.0 was taken out of Apple's review in App Store Connect.",
  } as const;

  for (const state of ["approved", "rejected", "cancelled"] as const) {
    const w = world();
    const id = w.start();
    w.comments.push(bot(6, marker({ state, version: "1.0.0", appId: "4242" })));
    await w.run();

    expect(w.posts.map((p) => p.text)).toEqual([words[state]]);
    expect(w.posts[0]?.ref).toBe(`${id}:${state}`);
    expect(w.row()?.state).toBe(state);
    expect(w.row()?.nextCheckAt).toBeNull();
  }

  const w = world();
  w.start();
  const blocks: unknown[] = [];
  w.deps.post = async (message) => void blocks.push(message.blocks);
  w.comments.push(bot(6, marker({ state: "rejected", version: "1.0.0", appId: "4242" })));
  await w.run();
  expect(JSON.stringify(blocks)).toContain("https://appstoreconnect.apple.com/apps/4242/distribution");
});

test("without an app id the link goes to the list of apps", async () => {
  const w = world();
  w.start();
  const blocks: unknown[] = [];
  w.deps.post = async (message) => void blocks.push(message.blocks);
  w.comments.push(bot(6, marker({ state: "rejected", version: "1.0.0" })));
  await w.run();

  expect(JSON.stringify(blocks)).toContain("https://appstoreconnect.apple.com/apps|");
});

test("a failed store step says why and ends the row", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ ok: false, reason: "Apple refused the key." })));
  await w.run();

  expect(w.posts.map((p) => p.text)).toEqual(["Sending to Apple failed: Apple refused the key."]);
  expect(w.row()).toMatchObject({ state: "failed", reason: "Apple refused the key." });
});

test("a post that fails leaves the state as it was, so the next round tries again", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "approved", version: "1.0.0" })));
  w.state.postFails = true;
  await w.run();
  expect(w.row()?.state).toBe("submitting");
  w.state.postFails = false;
  await w.run();
  expect(w.posts).toHaveLength(1);
  expect(w.row()?.state).toBe("approved");
});

test("a send with no marker for more than two hours means failed", async () => {
  const w = world();
  w.start();
  w.after(2 * hour);
  await w.run();
  expect(w.row()?.state).toBe("submitting");
  w.after(2 * hour + 1);
  await w.run();

  expect(w.posts.map((p) => p.text)).toEqual(["Sending to Apple failed: The run stopped before it reported."]);
  expect(w.row()).toMatchObject({ state: "failed", reason: "The run stopped before it reported." });
});

test("a lost check of a row Apple already has says the follow-up stopped, not that the send failed", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0", appId: "9" })));
  await w.run();
  w.after(hour);
  await w.run();
  expect(w.row()?.dispatchedAt).not.toBeNull();
  w.after(hour + 2 * hour + 1);
  await w.run();

  expect(w.posts.map((p) => p.text)).toEqual([
    "Apple has v1.0.0 for review.",
    "Following Apple's review stopped for v1.0.0: The check stopped before it reported. Look in App Store Connect. The reviewer sign-in code is still set on the API; the next send replaces it.",
  ]);
  expect(w.row()?.state).toBe("failed");
});

test("a failed send that left the reviewer code says it is still set", async () => {
  const w = world();
  w.start();
  const reason =
    "Sending the version to Apple's review failed. Check App Store Connect before trying again. The reviewer code is still set on the production Worker.";
  w.comments.push(bot(6, marker({ ok: false, reason })));
  await w.run();

  expect(w.posts).toHaveLength(1);
  expect(w.posts[0]?.text).toContain("Sending to Apple failed: Sending the version to Apple's review failed.");
  expect(w.posts[0]?.text).toContain("The reviewer sign-in code is still set on the API; the next send replaces it.");
  expect(w.posts[0]?.text).not.toContain("still set on the production Worker");
  expect(w.row()?.state).toBe("failed");
});

test("a run that never reported ends its row after two hours, and stops counting as a production step", async () => {
  const w = world();
  const production = new AppProductionStore(w.f.path);
  stores.push(production);
  w.start();
  expect(production.stepRunning(w.f.repository.id)).toBe(true);
  w.after(2 * hour + 1);
  await w.run();
  expect(w.row()?.state).toBe("failed");
  expect(production.stepRunning(w.f.repository.id)).toBe(false);
});

test("waiting for a build is tried again an hour later with the same send, and six waits mean failed", async () => {
  const w = world();
  w.start({ auto: true });
  let id = 6;

  for (let tries = 1; tries <= 5; tries++) {
    w.comments.push(bot(id++, marker({ state: "waiting_for_build", version: "1.0.0" })));
    await w.run();
    expect(w.row()).toMatchObject({ state: "waiting_for_build", tries });
    expect(w.posts).toEqual([]);
    // Not due yet: nothing is sent.
    expect(w.dispatched).toHaveLength(tries - 1);
    w.after(tries * hour);
    await w.run();
    expect(w.dispatched).toHaveLength(tries);
  }

  expect(w.dispatched.at(-1)).toMatchObject({
    workflow: "store-review.yml",
    inputs: { action: "submit", sha, api_url: "https://api.shop.test", after: iso(t0 - hour) },
  });

  w.comments.push(bot(id++, marker({ state: "waiting_for_build", version: "1.0.0" })));
  await w.run();

  expect(w.row()).toMatchObject({ state: "failed", tries: 6 });
  expect(w.posts.map((p) => p.text)).toEqual([
    "Apple has not finished processing the build after 6 failed hourly checks in a row. Nothing more will be sent for this release; the next release offers Submit again.",
  ]);
});

test("a run is not started while a production step of the repository runs, and is started once it ends", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0", appId: "9" })));
  await w.run();
  w.after(hour);
  w.state.stepRunning = true;
  await w.run();
  w.after(2 * hour);
  await w.run();

  expect(w.dispatched).toEqual([]);
  // Left due: neither a failure nor a try.
  expect(w.row()).toMatchObject({ state: "in_review", tries: 0, checkFails: 0, dispatchFailingSince: null });
  expect(w.submissions.due(iso(t0 + 2 * hour))).toHaveLength(1);

  w.state.stepRunning = false;
  await w.run();
  expect(w.dispatched).toHaveLength(1);
});

test("a check dispatch carries the stored version, and the baseline moves before it starts", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0", appId: "9" })));
  await w.run();
  w.comments.push(bot(9, "something else"));
  w.after(hour);
  await w.run();

  expect(w.dispatched).toEqual([
    {
      workflow: "store-review.yml",
      inputs: { action: "check", sha, api_url: "https://api.shop.test", version: "1.0.0" },
      baseline: 9,
    },
  ]);
  expect(w.row()?.nextCheckAt).toBe(iso(t0 + 2 * hour));
  // The same hour again: nothing is sent twice.
  await w.run();
  expect(w.dispatched).toHaveLength(1);
});

test("a dispatch that throws is logged, leaves the row alive, and is tried again ten minutes later", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0" })));
  await w.run();
  w.after(hour);
  w.state.dispatchFails = true;
  await w.run();

  expect(w.row()?.state).toBe("in_review");
  expect(w.row()?.nextCheckAt).toBe(iso(t0 + hour + 10 * 60_000));
  expect(w.posts.map((p) => p.text)).toEqual(["Apple has v1.0.0 for review."]);
  await w.run();
  expect(w.dispatched).toHaveLength(1);
  w.state.dispatchFails = false;
  w.after(hour + 10 * 60_000);
  await w.run();
  expect(w.dispatched).toHaveLength(2);
});

test("a check run that never reports fails the row two hours after its dispatch", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0" })));
  await w.run();
  w.after(hour);
  await w.run();
  expect(w.dispatched).toHaveLength(1);
  // The run is still out: nothing is sent again while it may yet report.
  w.after(2 * hour);
  await w.run();
  expect(w.dispatched).toHaveLength(1);
  expect(w.row()?.state).toBe("in_review");
  w.after(3 * hour + 1);
  await w.run();

  expect(w.dispatched).toHaveLength(1);
  expect(w.posts.at(-1)?.text).toBe(
    "Following Apple's review stopped for v1.0.0: The check stopped before it reported. Look in App Store Connect. The reviewer sign-in code is still set on the API; the next send replaces it.",
  );
  expect(w.row()).toMatchObject({ state: "failed", reason: "The run stopped before it reported." });
});

test("a send-again run that never reports fails a waiting row two hours after its dispatch", async () => {
  const w = world();
  w.start({ auto: true });
  w.comments.push(bot(6, marker({ state: "waiting_for_build", version: "1.0.0" })));
  await w.run();
  w.after(hour);
  await w.run();
  expect(w.dispatched).toHaveLength(1);
  w.after(2 * hour);
  await w.run();
  expect(w.dispatched).toHaveLength(1);
  w.after(3 * hour + 1);
  await w.run();

  expect(w.dispatched).toHaveLength(1);
  expect(w.row()).toMatchObject({ state: "failed", reason: "The run stopped before it reported." });
});

test("comments are read only for rows that need them", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0" })));
  let reads = 0;
  w.deps.github = {
    comments: async () => {
      reads += 1;
      return w.comments;
    },
  };
  await w.run();
  expect(reads).toBe(1);
  // In review and not due, with no run out: nothing is read.
  w.after(10 * 60_000);
  await w.run();
  await w.run();
  expect(reads).toBe(1);
  w.after(hour);
  await w.run();
  expect(reads).toBe(2);
  // The check is out, so it is read to see whether it reported.
  await w.run();
  expect(reads).toBe(3);
});

test("a gave up message that cannot be posted leaves the count where it was", async () => {
  const w = world();
  w.start({ auto: true });
  for (let id = 6; id <= 9; id++) {
    w.comments.length = 0;
    w.comments.push(bot(id, marker({ state: "waiting_for_build", version: "1.0.0" })));
    await w.run();
    w.after((id - 5) * hour);
    await w.run();
  }
  w.comments.push(bot(10, marker({ state: "waiting_for_build", version: "1.0.0" })));
  await w.run();
  expect(w.row()).toMatchObject({ state: "waiting_for_build", tries: 5 });
  w.after(5 * hour);
  await w.run();
  w.comments.push(bot(11, marker({ state: "waiting_for_build", version: "1.0.0" })));
  w.state.postFails = true;
  await w.run();
  expect(w.row()).toMatchObject({ state: "waiting_for_build", tries: 5 });
  w.state.postFails = false;
  await w.run();
  expect(w.row()).toMatchObject({ state: "failed", tries: 6 });
});

test("14 days in review means it stops and says so", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0", appId: "9" })));
  await w.run();
  w.posts.length = 0;
  w.after(14 * 24 * hour - 1);
  await w.run();
  expect(w.row()?.state).toBe("in_review");
  w.after(14 * 24 * hour + 1);
  await w.run();

  expect(w.posts.map((p) => p.text)).toEqual([
    "Still in Apple's review after 14 days. I've stopped checking; look in App Store Connect.",
  ]);
  expect(w.row()?.state).toBe("failed");
});

test("a reply to a rejection creates a goal, and a reply to an approval says there is nothing to answer", async () => {
  const w = world();
  const id = w.start();
  w.comments.push(bot(6, marker({ state: "rejected", version: "1.0.0" })));
  await w.run();
  const said: string[] = [];
  const goals: { title: string; description: string; repositoryId: string }[] = [];
  const noted = (ref: string, ts: string) => w.slack.noted({ kind: "store", ref, channel: "D1", ts });
  noted(`${id}:rejected`, "1.1");
  noted(`${id}:approved`, "2.2");
  const deps = {
    slack: w.slack,
    goals: {
      create: (goal: (typeof goals)[number]) => {
        goals.push(goal);
        return { id: "goal-1" };
      },
      summary: () => null,
    },
    settings: w.f.settings,
    submissions: w.submissions,
    repositories: w.f.repositories,
    log: () => undefined,
    now: () => t0,
    say: async (_c: string, text: string) => void said.push(text),
  } as unknown as SlackDeps;
  const reply = (thread: string, text: string, n: number) =>
    handleSlack(deps, {
      type: "events_api",
      payload: {
        event_id: `e${n}`,
        event: {
          type: "message",
          channel_type: "im",
          channel: "D1",
          user: owner,
          text,
          ts: `9.${n}`,
          thread_ts: thread,
        },
      },
    });

  await reply("1.1", "\nThe screenshots show a price\nMore words", 1);
  expect(goals).toEqual([
    {
      repositoryId: w.f.repository.id,
      title: "Fix for Apple's review: The screenshots show a price",
      description: expect.stringContaining("The screenshots show a price"),
      provider: "claude",
    },
  ]);
  expect(goals[0]?.description).toContain("v1.0.0");
  expect(said.at(-1)).toBe("I've set a goal to change that. I'll offer Submit again after its release.");

  await reply("2.2", "thanks", 2);
  expect(goals).toHaveLength(1);
  expect(said.at(-1)).toContain("nothing to answer");
});

test("a due row for an app without an API address cannot send again and ends", async () => {
  const w = world();
  w.start({ auto: true });
  w.comments.push(bot(6, marker({ state: "waiting_for_build", version: "1.0.0" })));
  await w.run();
  w.state.apiUrl = null;
  w.after(hour);
  await w.run();

  expect(w.dispatched).toEqual([]);
  expect(w.row()?.state).toBe("failed");
});

test("every page of a commit's comments is read, oldest first, so the newest marker is found", async () => {
  const comment = (id: number) => ({ id, body: `c${id}`, user: { login: "github-actions[bot]", type: "Bot" } });
  const pages = [Array.from({ length: 100 }, (_, i) => comment(i + 1)), [comment(101)]];
  const asked: string[] = [];
  const fetcher = (async (url: URL) => {
    asked.push(`${url.pathname}${url.search}`);
    const page = Number(url.searchParams.get("page") ?? "1");
    return Response.json(pages[page - 1] ?? []);
  }) as unknown as typeof fetch;
  const found = await githubCommits({ token: "t", fetcher }).comments("acme", "shop", "a".repeat(40));

  expect(found).toHaveLength(101);
  expect(found.at(-1)?.id).toBe(101);
  expect(found[0]?.id).toBe(1);
  expect(asked).toHaveLength(2);
});

test("at most ten pages of comments are read", async () => {
  let calls = 0;
  const fetcher = (async () => {
    calls += 1;
    return Response.json(Array.from({ length: 100 }, (_, i) => ({ id: calls * 1000 + i, body: "x", user: null })));
  }) as unknown as typeof fetch;
  const found = await githubCommits({ token: "t", fetcher }).comments("acme", "shop", "a".repeat(40));

  expect(calls).toBe(10);
  expect(found).toHaveLength(1000);
});

test("a success marker with no known state fails the row", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "something_new" })));
  await w.run();

  expect(w.posts.map((p) => p.text)).toEqual(["Sending to Apple failed: The run reported no state."]);
  expect(w.row()).toMatchObject({ state: "failed", reason: "The run reported no state." });
});

const unreadable = "The reviewer code could not be removed.";
const codeLine = "The reviewer sign-in code could not be removed from the app; it stops working after 10 wrong tries.";

test("a failed check of a row in review is tried again in an hour and says nothing", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0", appId: "9" })));
  await w.run();
  w.posts.length = 0;
  w.after(hour);
  await w.run();
  w.comments.push(bot(7, marker({ ok: false, reason: "Apple did not answer." })));
  w.after(hour + 5 * 60_000);
  await w.run();

  expect(w.posts).toEqual([]);
  expect(w.row()).toMatchObject({
    state: "in_review",
    checkFails: 1,
    dispatchedAt: null,
    nextCheckAt: iso(t0 + 2 * hour + 5 * 60_000),
  });
});

test("six failed checks in a row fail the row, and a good check in between starts the count again", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0", appId: "4242" })));
  await w.run();
  w.posts.length = 0;
  let id = 7;
  let step = 1;
  const check = async (body: object) => {
    w.after(step++ * hour);
    w.comments.push(bot(id++, marker(body)));
    await w.run();
  };

  for (let n = 0; n < 5; n++) await check({ ok: false, reason: "Apple did not answer." });
  expect(w.row()).toMatchObject({ state: "in_review", checkFails: 5 });
  await check({ state: "in_review", version: "1.0.0" });
  expect(w.row()).toMatchObject({ state: "in_review", checkFails: 0 });
  for (let n = 0; n < 5; n++) await check({ ok: false, reason: "Apple did not answer." });
  expect(w.row()).toMatchObject({ state: "in_review", checkFails: 5 });
  expect(w.posts).toEqual([]);
  await check({ ok: false, reason: "Apple did not answer." });

  expect(w.row()).toMatchObject({ state: "failed" });
  expect(w.posts.map((p) => p.text)).toEqual([
    "Apple's review state could not be read 6 times in a row. Look in App Store Connect.",
  ]);
  expect(w.posts[0]?.ref).toBe(`${w.current.id}:failed`);
});

test("a failed check still ends the row once 14 days in review have passed", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0", appId: "9" })));
  await w.run();
  w.posts.length = 0;
  w.after(14 * 24 * hour + 1);
  w.comments.push(bot(7, marker({ ok: false, reason: "Apple did not answer." })));
  await w.run();

  expect(w.posts.map((p) => p.text)).toEqual([
    "Still in Apple's review after 14 days. I've stopped checking; look in App Store Connect.",
  ]);
  expect(w.row()?.state).toBe("failed");
});

test("a failed submit run still fails the row, whether it was sending or waiting for a build", async () => {
  const waiting = world();
  waiting.start({ auto: true });
  waiting.comments.push(bot(6, marker({ state: "waiting_for_build", version: "1.0.0" })));
  await waiting.run();
  waiting.after(hour);
  await waiting.run();
  waiting.comments.push(bot(7, marker({ ok: false, reason: "Apple refused the key." })));
  await waiting.run();

  expect(waiting.row()).toMatchObject({ state: "failed", reason: "Apple refused the key." });
  expect(waiting.posts.at(-1)?.text).toBe("Sending to Apple failed: Apple refused the key.");
});

test("a check that read the state but could not remove the reviewer code still reports the state", async () => {
  const lines = {
    approved: `Apple approved v1.0.0. It is going live on the App Store now. ${codeLine}`,
    rejected: `Apple rejected v1.0.0. Apple's reason is in App Store Connect. Reply here with what to change and I'll set a goal. ${codeLine}`,
    cancelled: `v1.0.0 was taken out of Apple's review in App Store Connect. ${codeLine}`,
  } as const;

  for (const state of ["approved", "rejected", "cancelled"] as const) {
    const w = world();
    w.start();
    w.comments.push(bot(6, marker({ state, version: "1.0.0", reason: unreadable })));
    await w.run();

    expect(w.posts.map((p) => p.text)).toEqual([lines[state]]);
    expect(w.row()?.state).toBe(state);
  }

  const w = world();
  w.start({ auto: true });
  w.comments.push(bot(6, marker({ state: "approved", version: "1.0.0", reason: unreadable })));
  await w.run();
  expect(w.submissions.everApproved(w.f.repository.id)).toBe(true);
});

test("a dispatch that keeps failing for a waiting row counts as a try, and six tries give up", async () => {
  const w = world();
  w.start({ auto: true });
  w.comments.push(bot(6, marker({ state: "waiting_for_build", version: "1.0.0" })));
  await w.run();
  expect(w.row()?.tries).toBe(1);
  w.state.dispatchFails = true;
  w.after(hour);

  for (let n = 2; n <= 5; n++) {
    await w.run();
    expect(w.row()).toMatchObject({ state: "waiting_for_build", tries: n });
    w.after(hour + (n - 1) * 10 * 60_000);
  }

  expect(w.posts).toEqual([]);
  await w.run();

  expect(w.row()).toMatchObject({ state: "failed" });
  expect(w.posts.map((p) => p.text)).toEqual([
    "Apple has not finished processing the build after 6 failed hourly checks in a row. Nothing more will be sent for this release; the next release offers Submit again.",
  ]);
});

test("dispatches that fail for a day in a row fail the row, and one that works starts the day again", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0", appId: "9" })));
  await w.run();
  w.posts.length = 0;
  w.state.dispatchFails = true;
  let now = hour;
  w.after(now);
  await w.run();
  expect(w.row()?.dispatchFailingSince).toBe(iso(t0 + hour));

  while (now < hour + 24 * hour - 10 * 60_000) {
    now += 10 * 60_000;
    w.after(now);
    await w.run();
  }

  expect(w.row()?.state).toBe("in_review");
  expect(w.posts).toEqual([]);
  now += 10 * 60_000;
  w.after(now);
  await w.run();

  expect(w.row()).toMatchObject({ state: "failed" });
  expect(w.posts.map((p) => p.text)).toEqual([
    "Following Apple's review stopped for v1.0.0: Couldn't start the check on GitHub for a day. Look in App Store Connect. The reviewer sign-in code is still set on the API; the next send replaces it.",
  ]);
  expect(w.posts[0]?.ref).toBe(`${w.current.id}:failed`);

  const again = world();
  again.start();
  again.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0", appId: "9" })));
  await again.run();
  again.state.dispatchFails = true;
  again.after(hour);
  await again.run();
  expect(again.row()?.dispatchFailingSince).toBe(iso(t0 + hour));
  again.state.dispatchFails = false;
  again.after(hour + 10 * 60_000);
  await again.run();
  again.comments.push(bot(7, marker({ state: "in_review", version: "1.0.0" })));
  again.after(hour + 20 * 60_000);
  await again.run();
  expect(again.row()?.dispatchFailingSince).toBeNull();
});

test("a row in review without a start time counts its 14 days from when it was created", async () => {
  const w = world();
  w.start();
  w.comments.push(bot(6, marker({ state: "submitted", version: "1.0.0", appId: "9" })));
  await w.run();
  // A row from before the start time was kept.
  const db = new DatabaseSync(w.f.path);
  db.prepare("UPDATE app_store_submissions SET review_started_at = NULL WHERE id = ?").run(w.current.id);
  db.close();
  w.posts.length = 0;
  // A check that was started recently must not move the 14 days on.
  w.after(13 * 24 * hour);
  await w.run();
  expect(w.row()?.dispatchedAt).toBe(iso(t0 + 13 * 24 * hour));
  w.after(14 * 24 * hour + 1);
  await w.run();

  expect(w.posts.map((p) => p.text)).toEqual([
    "Still in Apple's review after 14 days. I've stopped checking; look in App Store Connect.",
  ]);
  expect(w.row()?.state).toBe("failed");
});

test("a second reply to a rejection adds no second goal while the first is not finished", async () => {
  const w = world();
  const id = w.start();
  w.comments.push(bot(6, marker({ state: "rejected", version: "1.0.0" })));
  await w.run();
  const said: string[] = [];
  const goals: { title: string }[] = [];
  const progress = { value: "planning" };
  w.slack.noted({ kind: "store", ref: `${id}:rejected`, channel: "D1", ts: "1.1" });
  const deps = {
    slack: w.slack,
    goals: {
      create: (goal: { title: string }) => {
        goals.push(goal);
        return { id: `goal-${goals.length}` };
      },
      summary: (goalId: string) => ({ id: goalId, progress: progress.value }),
    },
    settings: w.f.settings,
    submissions: w.submissions,
    repositories: w.f.repositories,
    log: () => undefined,
    now: () => t0,
    say: async (_c: string, text: string) => void said.push(text),
  } as unknown as SlackDeps;
  const reply = (text: string, n: number) =>
    handleSlack(deps, {
      type: "events_api",
      payload: {
        event_id: `e${n}`,
        event: {
          type: "message",
          channel_type: "im",
          channel: "D1",
          user: owner,
          text,
          ts: `9.${n}`,
          thread_ts: "1.1",
        },
      },
    });

  await reply("Remove the price from the screenshots", 1);
  await reply("Also the age rating", 2);
  expect(goals).toHaveLength(1);
  expect(said.at(-1)).toBe("A fix for this rejection is already under way: goal goal-1");

  // Once that goal is finished, a new reply starts a new one.
  progress.value = "done";
  await reply("Now the name is too long", 3);
  expect(goals).toHaveLength(2);
  expect(w.submissions.get(id)?.fixGoalId).toBe("goal-2");
});

test("a row waiting for a build that cannot be checked for a day says following stopped, with the version", async () => {
  const w = world();
  w.start({ auto: true });
  w.comments.push(bot(6, marker({ state: "waiting_for_build", version: "1.0.0" })));
  await w.run();
  w.posts.length = 0;
  // A failed start counts as a try for this row, so seed a streak that began a day ago with tries to spare.
  const db = new DatabaseSync(w.f.path);
  db.prepare("UPDATE app_store_submissions SET dispatch_failing_since = ?, tries = 1 WHERE id = ?").run(
    iso(t0),
    w.current.id,
  );
  db.close();
  w.state.dispatchFails = true;
  w.after(24 * hour);
  await w.run();

  expect(w.row()?.state).toBe("failed");
  expect(w.posts.map((p) => p.text)).toEqual([
    "Following Apple's review stopped for v1.0.0: Couldn't start the check on GitHub for a day. Look in App Store Connect.",
  ]);
});

test("a lost run of a row still waiting for a build leaves no line about the reviewer code, which is not set yet", async () => {
  const w = world();
  w.start({ auto: true });
  w.comments.push(bot(6, marker({ state: "waiting_for_build", version: "1.0.0" })));
  await w.run();
  w.posts.length = 0;
  w.after(hour);
  await w.run();
  w.after(hour + 2 * hour + 1);
  await w.run();

  expect(w.posts.map((p) => p.text)).toEqual([
    "Following Apple's review stopped for v1.0.0: The check stopped before it reported. Look in App Store Connect.",
  ]);
});
