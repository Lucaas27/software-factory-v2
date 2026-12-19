import { afterEach, expect, test } from "vitest";
import { ActionsSecretError } from "../src/scm/github-secrets.ts";
import { createSlackChat } from "../src/server/slack-chat.ts";
import { handleSlack, type SlackDeps } from "../src/slack/handle.ts";
import { proposalMessage, settledMessage } from "../src/slack/messages.ts";
import { AppProductionStore } from "../src/storage/app-production.ts";
import { AppReleaseStore } from "../src/storage/app-releases.ts";
import { openDatabase } from "../src/storage/database.ts";
import { SlackStore } from "../src/storage/slack.ts";
import { TokenStore } from "../src/storage/tokens.ts";
import { cleanLead, openLead } from "./lead-fixture.ts";

const owner = "U0OWNER";
const sha = (c: string) => c.repeat(40);
const at = "2026-12-18T10:00:00.000Z";
const stores: { close(): void }[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  cleanLead();
});

function world(options: { setUp?: boolean; notes?: string; lastOk?: string } = {}) {
  const f = openLead();
  const apps = new AppReleaseStore(f.path);
  const store = new AppProductionStore(f.path);
  const slack = new SlackStore(f.path, { now: () => f.clock.now });
  stores.push(apps, store, slack);
  slack.setOwner(owner);
  apps.markApp(f.repository.id);
  apps.markOk(f.repository.id, options.lastOk ?? sha("1"), at);

  if (options.setUp) {
    store.markSetupStarting(f.repository.id, sha("0"), at);
    store.markSetup(f.repository.id, true);
  }

  const release = store.propose({
    repositoryId: f.repository.id,
    goalId: "g1",
    sha: sha("1"),
    version: "1.2.0",
    notes: options.notes ?? "## 1.2.0 (2026-12-18)\n\n### Features\n* add streaks\n* add reminders\n",
    databaseChange: "Adds a table and a column.",
    at,
  })!;
  const dispatched: { owner: string; name: string; workflow: string; ref: string; inputs?: Record<string, string> }[] =
    [];
  const said: { channel: string; thread?: string; text: string }[] = [];
  const github = { fail: null as Error | null, baselineFails: false, baseline: 7 };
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
    production: {
      store,
      baseline: async () => {
        if (github.baselineFails) throw new ActionsSecretError("GitHub could not be reached. Try again.");
        return github.baseline;
      },
      dispatch: async (input) => {
        dispatched.push(input);
        if (github.fail) throw github.fail;
      },
    },
  };
  const logged: string[] = [];
  let count = 0;
  const click = (action: string, value = release.id, user = owner) =>
    handleSlack(deps, {
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: user },
        channel: { id: "D1" },
        message: { ts: "1.1" },
        actions: [{ action_id: action, value, action_ts: `${++count}` }],
      },
    });

  return { ...f, apps, store, slack, release, dispatched, said, github, deps, click, logged };
}

const texts = (message: ReturnType<typeof proposalMessage>) => JSON.stringify(message.blocks);
const buttons = (message: ReturnType<typeof proposalMessage>) =>
  message.blocks.flatMap((block) =>
    block.type === "actions" ? (block.elements as { action_id: string; value: string }[]) : [],
  );

test("the proposal is plain text, with its buttons and a verbatim link only", () => {
  const f = world({ setUp: true, notes: "### Features\n* add <!channel> *streaks* <https://evil.example|x>\n" });
  const [pending] = f.slack.unposted();
  const message = proposalMessage(pending!);
  expect(pending).toMatchObject({ kind: "production", ref: `${f.release.id}:release` });
  expect(message.text).toBe("A release is ready for production.");
  expect(message.text).not.toContain("streaks");
  const shown = texts(message);
  expect(shown).toContain("shop v1.2.0 is ready for production.");
  expect(shown).toContain("add <!channel> *streaks* <https://evil.example|x>");
  expect(shown).toContain("Adds a table and a column.");
  // Everything someone else wrote sits in a plain_text field; only links are markup.
  for (const block of message.blocks) {
    if (block.type === "section" && block.text.type === "mrkdwn") {
      expect(block.text.verbatim).toBe(true);
      expect(block.text.text).toMatch(/^<https:\/\/[^>]+>(\s+<https:\/\/[^>]+>)*$/);
      expect(block.text.text).not.toContain("channel");
    }
  }
  expect(buttons(message).map((button) => button.action_id)).toEqual(["release", "not_yet"]);
  expect(buttons(message).every((button) => button.value === f.release.id)).toBe(true);
});

test("at most ten changes are listed, then how many more", () => {
  const notes = `### Features\n${Array.from({ length: 13 }, (_, n) => `* change ${n + 1}`).join("\n")}\n`;
  const f = world({ setUp: true, notes });
  const shown = texts(proposalMessage(f.slack.unposted()[0]!));
  expect(shown).toContain("change 10");
  expect(shown).not.toContain("change 11");
  expect(shown).toContain("and 3 more");
});

test("the staging line appears only when staging has moved on", () => {
  const same = world({ setUp: true, lastOk: sha("1") });
  expect(texts(proposalMessage(same.slack.unposted()[0]!))).not.toContain("Staging has newer commits");
  cleanLead();
  const moved = world({ setUp: true, lastOk: sha("2") });
  expect(texts(proposalMessage(moved.slack.unposted()[0]!))).toContain(
    "Staging has newer commits; Release still sends this one.",
  );
});

test("before production is set up, the proposal offers Set up production instead of Release", () => {
  const f = world();
  const [pending] = f.slack.unposted();
  expect(pending?.ref).toBe(`${f.release.id}:setup`);
  expect(buttons(proposalMessage(pending!)).map((button) => button.action_id)).toEqual([
    "set_up_production",
    "not_yet",
  ]);
});

test("a proposal is posted once, only while it can be tapped, and again as Release once production is set up", () => {
  const f = world();
  const [first] = f.slack.unposted();
  f.slack.posted({ kind: "production", ref: first!.ref, channel: "D1", ts: "1.1" });
  expect(f.slack.unposted()).toEqual([]);
  // Setup finished: the same proposal is posted again, with Release.
  f.store.markSetupStarting(f.repository.id, sha("0"), at);
  f.store.markSetup(f.repository.id, true);
  const [again] = f.slack.unposted();
  expect(again?.ref).toBe(`${f.release.id}:release`);
  f.slack.posted({ kind: "production", ref: again!.ref, channel: "D1", ts: "2.2" });
  expect(f.slack.unposted()).toEqual([]);
});

test("a declined or superseded proposal is not posted", () => {
  const f = world({ setUp: true });
  f.store.decline(f.release.id);
  expect(f.slack.unposted()).toEqual([]);
  cleanLead();
  const g = world({ setUp: true });
  g.store.propose({
    repositoryId: g.repository.id,
    goalId: "g2",
    sha: sha("2"),
    version: "1.3.0",
    notes: "* more\n",
    databaseChange: "None.",
    at,
  });
  expect(g.slack.unposted().map((pending) => pending.ref)).toEqual([expect.stringMatching(/:release$/)]);
  expect(g.slack.unposted()[0]?.ref.startsWith(g.release.id)).toBe(false);
});

test("Release starts release.yml once with the stored commit and version, and says so", async () => {
  const f = world({ setUp: true });
  await f.click("release");
  expect(f.dispatched).toEqual([
    {
      owner: "acme",
      name: "shop",
      workflow: "release.yml",
      ref: "main",
      inputs: { sha: sha("1"), version: "1.2.0" },
    },
  ]);
  expect(f.store.get(f.release.id)?.state).toBe("releasing");
  expect(f.said).toEqual([{ channel: "D1", thread: "1.1", text: "Releasing v1.2.0. I'll tell you how it went." }]);
  // A second tap, even a new click event, starts nothing.
  await f.click("release");
  expect(f.dispatched).toHaveLength(1);
  expect(f.said[1]?.text).toContain("already dealt with");
  expect(f.logged).toEqual([expect.stringContaining("shop v1.2.0")]);
});

test("a click by someone else is ignored", async () => {
  const f = world({ setUp: true });
  await f.click("release", f.release.id, "U0OTHER");
  await f.click("not_yet", f.release.id, "U0OTHER");
  expect(f.dispatched).toEqual([]);
  expect(f.said).toEqual([]);
  expect(f.store.get(f.release.id)?.state).toBe("proposed");
});

test("a release that could not be started goes back to proposed and says so", async () => {
  const f = world({ setUp: true });
  f.github.fail = new ActionsSecretError("GitHub could not start release.yml (404). Check the file.");
  await f.click("release");
  expect(f.store.get(f.release.id)).toMatchObject({ state: "proposed", tappedAt: null });
  expect(f.said[0]?.text).toContain("was not started");
  expect(f.said[0]?.text).toContain("GitHub could not start release.yml");
  expect(f.said[0]?.text).toContain("tap Release again");
  // The proposal can be tapped again.
  f.github.fail = null;
  await f.click("release");
  expect(f.store.get(f.release.id)?.state).toBe("releasing");
  expect(f.dispatched).toHaveLength(2);
});

test("a failure that is not a sentence for the owner is said plainly, without its text", async () => {
  const f = world({ setUp: true });
  f.github.fail = new Error("ghp_secret-token exploded");
  await f.click("release");
  expect(f.said[0]?.text).not.toContain("ghp_");
  expect(f.said[0]?.text).toContain("was not started");
  expect(f.store.get(f.release.id)?.state).toBe("proposed");
});

test("a proposal that was declined or overtaken cannot be tapped", async () => {
  const f = world({ setUp: true });
  f.store.propose({
    repositoryId: f.repository.id,
    goalId: "g2",
    sha: sha("2"),
    version: "1.3.0",
    notes: "* more\n",
    databaseChange: "None.",
    at,
  });
  await f.click("release");
  await f.click("set_up_production");
  await f.click("not_yet");
  expect(f.dispatched).toEqual([]);
  expect(f.said.map((said) => said.text)).toEqual([
    expect.stringContaining("already dealt with"),
    expect.stringContaining("already dealt with"),
    expect.stringContaining("already dealt with"),
  ]);
  expect(f.store.get(f.release.id)?.state).toBe("superseded");
});

test("Release is refused while production is not set up", async () => {
  const f = world();
  await f.click("release");
  expect(f.dispatched).toEqual([]);
  expect(f.said[0]?.text).toContain("Set up production");
  expect(f.store.get(f.release.id)?.state).toBe("proposed");
});

test("Set up production starts setup-production.yml once, on the proposal's own commit", async () => {
  const f = world();
  await f.click("set_up_production");
  expect(f.dispatched).toEqual([
    { owner: "acme", name: "shop", workflow: "setup-production.yml", ref: "main", inputs: { marker_sha: sha("1") } },
  ]);
  expect(f.dispatched[0]?.inputs).not.toHaveProperty("redeploy");
  expect(f.store.production(f.repository.id)).toMatchObject({ setupState: "starting", setupSha: sha("1") });
  expect(f.said[0]?.text).toBe("Setting up production. I'll post the release again when it's ready.");
  // The release itself stays tappable once setup is done.
  expect(f.store.get(f.release.id)?.state).toBe("proposed");
  await f.click("set_up_production");
  expect(f.dispatched).toHaveLength(1);
  expect(f.said[1]?.text).toBe("Production setup has already started.");
});

test("a setup that could not be started can be tapped again", async () => {
  const f = world();
  f.github.fail = new ActionsSecretError("GitHub could not be reached. Try again.");
  await f.click("set_up_production");
  expect(f.store.production(f.repository.id).setupState).toBe("none");
  expect(f.said[0]?.text).toContain("was not started");
  f.github.fail = null;
  f.github.baselineFails = true;
  await f.click("set_up_production");
  expect(f.store.production(f.repository.id).setupState).toBe("none");
  expect(f.dispatched).toHaveLength(1);
  f.github.baselineFails = false;
  await f.click("set_up_production");
  expect(f.store.production(f.repository.id).setupState).toBe("starting");
});

test("Not yet declines and says when the next proposal comes", async () => {
  const f = world({ setUp: true });
  await f.click("not_yet");
  expect(f.store.get(f.release.id)?.state).toBe("declined");
  expect(f.said[0]?.text).toBe("Fine. I'll propose again after the next goal.");
  expect(f.dispatched).toEqual([]);
});

test("Restore database uses the bookmark and commit stored with the release, once", async () => {
  const f = world({ setUp: true });
  f.store.tap(f.release.id, at);
  f.store.finish(f.release.id, { ok: false, rolledBack: true, bookmark: "0000-abc", bookmarkAt: at }, at);
  await f.click("restore_database");
  expect(f.dispatched).toEqual([
    {
      owner: "acme",
      name: "shop",
      workflow: "restore-database.yml",
      ref: "main",
      inputs: { bookmark: "0000-abc", sha: sha("1") },
    },
  ]);
  expect(f.store.get(f.release.id)?.restoreState).toBe("restoring");
  await f.click("restore_database");
  expect(f.dispatched).toHaveLength(1);
  expect(f.said[1]?.text).toContain("already dealt with");
});

test("a restore is not started for a release with nothing offered, whatever the click carries", async () => {
  const f = world({ setUp: true });
  await f.click("restore_database");
  await f.click("restore_database", "somewhere-else");
  expect(f.dispatched).toEqual([]);
  expect(f.said).toHaveLength(2);
});

test("a restore that could not be started is offered again", async () => {
  const f = world({ setUp: true });
  f.store.tap(f.release.id, at);
  f.store.finish(f.release.id, { ok: false, deployed: false, bookmark: "0000-abc", bookmarkAt: at }, at);
  f.github.fail = new ActionsSecretError("GitHub could not be reached. Try again.");
  await f.click("restore_database");
  expect(f.store.get(f.release.id)?.restoreState).toBe("offered");
  expect(f.said[0]?.text).toContain("was not started");
});

test("a reply in the thread of a proposal points to the buttons", async () => {
  const f = world({ setUp: true });
  f.slack.posted({ kind: "production", ref: `${f.release.id}:release`, channel: "D1", ts: "1.1" });
  await handleSlack(f.deps, {
    type: "events_api",
    payload: {
      event_id: "Ev1",
      event: {
        type: "message",
        channel_type: "im",
        channel: "D1",
        user: owner,
        text: "ok",
        ts: "2.2",
        thread_ts: "1.1",
      },
    },
  });
  expect(f.said[0]?.text).toContain("Tap Release or Not yet");
});

test("a message whose proposal was dealt with loses its buttons and says how it ended", async () => {
  const f = world();
  const [pending] = f.slack.unposted();
  f.slack.posted({ kind: "production", ref: pending!.ref, channel: "D1", ts: "1.1" });
  expect(f.slack.settled()).toEqual([]);
  await f.click("set_up_production");
  const [settled] = f.slack.settled();
  expect(settled).toMatchObject({ ref: `${f.release.id}:setup`, outcome: "Setting up production." });
  const after = settledMessage(settled!.outcome, f.slack.shown("production", settled!.ref));
  expect(buttons(after as never)).toEqual([]);
  expect(JSON.stringify(after.blocks)).toContain("shop v1.2.0 is ready for production.");
  expect(JSON.stringify(after.blocks)).toContain("Setting up production.");
  f.slack.closed(settled!.channel, settled!.ts);
  expect(f.slack.settled()).toEqual([]);

  // Setup done: the message of the first proposal is settled, the second one (with Release) is not.
  f.store.markSetup(f.repository.id, true);
  f.slack.posted({ kind: "production", ref: `${f.release.id}:release`, channel: "D1", ts: "2.2" });
  expect(f.slack.settled()).toEqual([]);
  await f.click("not_yet");
  expect(f.slack.settled().map((message) => [message.ref, message.outcome])).toEqual([
    [`${f.release.id}:release`, "You said not yet."],
  ]);
});

test("the chat posts the proposal once, with its buttons", async () => {
  const f = world({ setUp: true });
  const secretKey = Buffer.alloc(32, 7);
  const tokens = new TokenStore(f.path, { secretKey });
  stores.push(tokens);
  tokens.set("slack_bot", "xoxb-test-value");
  tokens.set("slack_app", "xapp-test-value");
  const posted: string[] = [];
  const chat = createSlackChat(f.path, {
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
  expect(posted[0]).toContain("shop v1.2.0 is ready for production.");
  expect(posted[0]).toContain('"action_id":"release"');
  expect(posted[0]).not.toContain("xoxb");
});

test("a dispatch that could not be reached says a run may have started", async () => {
  const f = world({ setUp: true });
  f.github.fail = new ActionsSecretError("GitHub could not be reached. Try again.");
  await f.click("release");
  expect(f.said[0]?.text).toContain("A run may already have started, so check GitHub before tapping again.");
  // Reading the comments started nothing, so that message does not say it.
  const g = world();
  g.github.baselineFails = true;
  await g.click("set_up_production");
  expect(g.said[0]?.text).not.toContain("may already have started");
});

test("a Set up production tap after setup is done says so", async () => {
  const f = world({ setUp: true });
  await f.click("set_up_production");
  expect(f.said[0]?.text).toBe("Production is already set up.");
  expect(f.dispatched).toEqual([]);
});

test("a link to the pull request at the end of a change is not shown", () => {
  const f = world({
    setUp: true,
    notes: "### Features\n* add streaks ([#12](https://github.com/acme/shop/pull/12))\n* add (x) reminders\n",
  });
  const shown = texts(proposalMessage(f.slack.unposted()[0]!));
  expect(shown).toContain("• add streaks");
  expect(shown).not.toContain("#12");
  expect(shown).toContain("add (x) reminders");
});

test("a rollback that failed is a failure, not a release", () => {
  const f = world({ setUp: true });
  f.store.tap(f.release.id, at);
  f.store.finish(f.release.id, { ok: false, deployed: true, rolledBack: false }, at);
  expect(f.store.get(f.release.id)?.state).toBe("failed");
});

test("a setup or restore tap whose baseline cannot be read is refused and dispatches nothing", async () => {
  const f = world();
  f.github.baselineFails = true;
  await f.click("set_up_production");
  expect(f.dispatched).toEqual([]);
  expect(f.store.production(f.repository.id).setupState).toBe("none");
  expect(f.said[0]?.text).toContain("could not be reached");

  const g = world({ setUp: true });
  g.store.tap(g.release.id, at);
  g.store.finish(g.release.id, { ok: false, rolledBack: true, bookmark: "0000-abc", bookmarkAt: at }, at);
  g.github.baselineFails = true;
  await g.click("restore_database");
  expect(g.dispatched).toEqual([]);
  expect(g.store.get(g.release.id)?.restoreState).toBe("offered");
  expect(g.said[0]?.text).toContain("could not be reached");
});

test("the baseline read at the tap is stored with the setup and the restore", async () => {
  const f = world();
  await f.click("set_up_production");
  expect(f.store.production(f.repository.id).setupAfter).toBe(7);
  const g = world({ setUp: true });
  g.store.tap(g.release.id, at);
  g.store.finish(g.release.id, { ok: false, rolledBack: true, bookmark: "0000-abc", bookmarkAt: at }, at);
  await g.click("restore_database");
  expect(g.store.get(g.release.id)?.restoreAfter).toBe(7);
});

test("Release is refused while another release of the app is running, and Restore while a release runs", async () => {
  const f = world({ setUp: true });
  await f.click("release");
  expect(f.dispatched).toHaveLength(1);

  const second = f.store.propose({
    repositoryId: f.repository.id,
    goalId: "g2",
    sha: sha("2"),
    version: "1.3.0",
    notes: "### Features\n* more\n",
    databaseChange: "No database change.",
    at,
  })!;
  await f.click("release", second.id);
  expect(f.dispatched).toHaveLength(1);
  expect(f.store.get(second.id)?.state).toBe("proposed");
  expect(f.said[1]?.text).toBe(
    "Another production step or App Store check is still running for shop. Try again in a few minutes.",
  );
  // The first release ends: the second can now be tapped.
  f.store.finish(f.release.id, { ok: true, kind: "none" }, at);
  await f.click("release", second.id);
  expect(f.dispatched).toHaveLength(2);
});

test("Restore database is refused while a release of the app runs", async () => {
  const f = world({ setUp: true });
  f.store.tap(f.release.id, at);
  f.store.finish(
    f.release.id,
    { ok: false, rolledBack: true, deployed: false, bookmark: "0000-abc", bookmarkAt: at },
    at,
  );
  expect(f.store.get(f.release.id)?.restoreState).toBe("offered");
  // A restore of another release is running, so this one has to wait.
  const other = f.store.propose({
    repositoryId: f.repository.id,
    goalId: "g2",
    sha: sha("2"),
    version: "1.3.0",
    notes: "",
    databaseChange: "No database change.",
    at,
  })!;
  const db = openDatabase(f.path);
  db.prepare("UPDATE app_production_releases SET state = 'releasing' WHERE id = ?").run(other.id);
  db.close();
  await f.click("restore_database");
  expect(f.dispatched).toEqual([]);
  expect(f.said[0]?.text).toBe(
    "Another production step or App Store check is still running for shop. Try again in a few minutes.",
  );
  expect(f.store.get(f.release.id)?.restoreState).toBe("offered");
});

test("Release is refused while setup is starting", async () => {
  const f = world({ setUp: true });
  const db = openDatabase(f.path);
  db.prepare("UPDATE app_production SET setup_state = 'starting'").run();
  db.close();
  expect(f.store.tap(f.release.id, at)).toBeNull();
  await f.click("release");
  expect(f.dispatched).toEqual([]);
});

test("Restore database is not started after a newer release was tapped", async () => {
  const f = world({ setUp: true });
  f.store.tap(f.release.id, at);
  f.store.finish(
    f.release.id,
    { ok: false, rolledBack: true, deployed: false, bookmark: "0000-abc", bookmarkAt: at },
    at,
  );
  const newer = f.store.propose({
    repositoryId: f.repository.id,
    goalId: "g2",
    sha: sha("2"),
    version: "1.3.0",
    notes: "",
    databaseChange: "No database change.",
    at,
  })!;
  await f.click("release", newer.id);
  await f.click("restore_database");
  expect(f.dispatched.map((one) => one.workflow)).toEqual(["release.yml"]);
  expect(f.said[1]?.text).toContain("already dealt with");
});

test("the Set up production confirm says what is put up, and that Release comes after", () => {
  const f = world();
  const [pending] = f.slack.unposted();
  expect(texts(proposalMessage(pending!))).toContain(
    "This creates the production Worker, database and bucket, once, and puts up the proposed version. Tap Release after it to run its database changes and make it live.",
  );
});
