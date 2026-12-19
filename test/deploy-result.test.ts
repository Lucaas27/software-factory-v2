import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { announceDeploy } from "../src/server/deploy-result.ts";

const sha = "60de6eb4bb460fcfee7fb77e84634fb147c4e552";
let dir: string;
let posted: string[];
const post = async (text: string) => {
  posted.push(text);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-deploy-result-"));
  mkdirSync(join(dir, "deploy"));
  posted = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const result = (value: unknown) => writeFileSync(join(dir, "deploy", "result.json"), JSON.stringify(value));

test("a finished deploy is told once, and its result is set aside", async () => {
  result({ ok: true, commit: sha, summary: `DEPLOY OK: ${sha} is running.`, finishedAt: "2026-12-19T10:12:00Z" });

  await announceDeploy({ dataDir: dir, post });
  await announceDeploy({ dataDir: dir, post });

  expect(posted).toEqual(["The factory was deployed: 60de6eb is running."]);
  expect(readdirSync(join(dir, "deploy"))).toEqual(["result.told.json"]);
});

test("a failed deploy says why", async () => {
  result({
    ok: false,
    commit: null,
    summary: "DEPLOY FAILED: the backup failed, so nothing was changed",
    finishedAt: "2026-12-19T10:12:00Z",
  });

  await announceDeploy({ dataDir: dir, post });

  expect(posted).toEqual(["The factory deploy failed: the backup failed, so nothing was changed"]);
});

test("a long reason is cut, and markup in it is never read as a link or a mention", async () => {
  result({ ok: false, commit: null, summary: `DEPLOY FAILED: <!channel> ${"x".repeat(400)}`, finishedAt: "x" });

  await announceDeploy({ dataDir: dir, post });

  expect(posted[0]).not.toContain("<!channel>");
  expect(posted[0]!.length).toBeLessThanOrEqual(260);
});

test("when Slack cannot be told, the result is told on a later round", async () => {
  result({ ok: true, commit: sha, summary: "DEPLOY OK", finishedAt: "2026-12-19T10:12:00Z" });

  await expect(
    announceDeploy({
      dataDir: dir,
      post: async () => {
        throw new Error("Slack is down");
      },
    }),
  ).rejects.toThrow("Slack is down");
  await announceDeploy({ dataDir: dir, post });

  expect(posted).toEqual(["The factory was deployed: 60de6eb is running."]);
  expect(readdirSync(join(dir, "deploy"))).toEqual(["result.told.json"]);
});

test("a deploy that finishes while the last one is being told is told next, not lost", async () => {
  result({ ok: true, commit: sha, summary: "DEPLOY OK", finishedAt: "2026-12-19T10:12:00Z" });

  await announceDeploy({
    dataDir: dir,
    post: async (text) => {
      posted.push(text);
      result({ ok: false, commit: null, summary: "DEPLOY FAILED: the worker logged a failure", finishedAt: "x" });
    },
  });
  await announceDeploy({ dataDir: dir, post });

  expect(posted).toEqual([
    "The factory was deployed: 60de6eb is running.",
    "The factory deploy failed: the worker logged a failure",
  ]);
});

test("a result that cannot be read is set aside, so it is not tried every round", async () => {
  writeFileSync(join(dir, "deploy", "result.json"), "{not json");

  await announceDeploy({ dataDir: dir, post });

  expect(posted).toEqual(["The factory deploy finished, but its result could not be read. Look at the server's log."]);
  expect(readdirSync(join(dir, "deploy"))).toEqual(["result.told.json"]);
});

test("with no result there is nothing to say", async () => {
  await announceDeploy({ dataDir: dir, post });
  rmSync(join(dir, "deploy"), { recursive: true });
  await announceDeploy({ dataDir: dir, post });

  expect(posted).toEqual([]);
});
