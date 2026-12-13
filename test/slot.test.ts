import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { cleanSlot, prepareSlot, type SlotSpec } from "../src/workers/slot.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(): SlotSpec & { base: string; write(path: string, content: string): void } {
  const base = mkdtempSync(join(tmpdir(), "factory-slot-"));
  roots.push(base);
  const homes = (root: string) => ({
    claude: join(root, "home", "claude"),
    codex: join(root, "home", "codex"),
    copilot: join(root, "home", "copilot"),
  });
  const write = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };

  return {
    base,
    write,
    root: join(base, "slot"),
    homes: homes(join(base, "slot")),
    masterHomes: homes(join(base, "master")),
    kept: join(base, "kept"),
    mirrors: join(base, "mirrors"),
    flutter: join(base, "no-flutter"),
  };
}

const codexSignIn = (refreshed: string, account = "me", token = "t") =>
  JSON.stringify({ tokens: { account_id: account, access_token: token }, last_refresh: refreshed });

test("cleaning a slot removes what a job left and keeps the package caches", async () => {
  const slot = fixture();
  slot.write(join(slot.homes.claude, ".claude", "settings.json"), "{}");
  slot.write(join(slot.homes.claude, ".gitconfig"), "[core]");
  slot.write(join(slot.homes.claude, ".npm", "package"), "x");
  slot.write(join(slot.root, "home", "git", ".npmrc"), "x");
  slot.write(join(slot.root, "tmp", "left"), "x");
  slot.write(join(slot.root, "stray"), "x");

  await cleanSlot(slot);

  expect(existsSync(join(slot.homes.claude, ".claude"))).toBe(false);
  expect(existsSync(join(slot.homes.claude, ".gitconfig"))).toBe(false);
  expect(existsSync(join(slot.root, "home", "git", ".npmrc"))).toBe(false);
  expect(existsSync(join(slot.root, "tmp"))).toBe(false);
  expect(existsSync(join(slot.root, "stray"))).toBe(false);
  expect(readFileSync(join(slot.homes.claude, ".npm", "package"), "utf8")).toBe("x");
});

test("a job works with a copy of the sign-in, and only a newer one of the same account comes back", async () => {
  const slot = fixture();
  const master = join(slot.masterHomes.codex, ".codex", "auth.json");
  const copy = join(slot.homes.codex, ".codex", "auth.json");
  const afterJob = async (content: string) => {
    slot.write(master, codexSignIn("2026-01-02T00:00:00Z"));
    await prepareSlot(slot);
    expect(readFileSync(copy, "utf8")).toBe(readFileSync(master, "utf8"));
    writeFileSync(copy, content);
    await cleanSlot(slot);

    return readFileSync(master, "utf8");
  };

  const refreshed = codexSignIn("2026-01-03T00:00:00Z", "me", "new");
  expect(await afterJob(refreshed)).toBe(refreshed);
  const unchanged = codexSignIn("2026-01-02T00:00:00Z");
  expect(await afterJob(codexSignIn("2026-01-01T00:00:00Z", "me", "old"))).toBe(unchanged);
  expect(await afterJob(codexSignIn("2027-01-01T00:00:00Z", "someone-else"))).toBe(unchanged);
  expect(await afterJob("not json")).toBe(unchanged);
  expect(existsSync(copy)).toBe(false);
});

test("a job's branch, uncommitted work included, is kept before the slot is wiped", async () => {
  const slot = fixture();
  const workspace = join(slot.root, "workspaces", "github", "acme", "app", "job-1");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@x", ...args], { cwd, encoding: "utf8" }).trim();
  mkdirSync(workspace, { recursive: true });
  git(workspace, "init", "-q", "-b", "feat/kept-1234abcd-1");
  slot.write(join(workspace, "a.txt"), "committed");
  git(workspace, "add", "-A");
  git(workspace, "commit", "-q", "-m", "feat: a");
  slot.write(join(workspace, "b.txt"), "not committed");
  const mirror = join(slot.mirrors, "github", "acme", "app.git");
  mkdirSync(mirror, { recursive: true });
  git(mirror, "init", "-q", "--bare");
  git(workspace, "push", "-q", mirror, "HEAD:refs/heads/main");

  await cleanSlot(slot);

  const kept = join(slot.kept, "github", "acme", "app.git");
  expect(git(kept, "show", "feat/kept-1234abcd-1:b.txt")).toBe("not committed");
  expect(git(kept, "show", "refs/remotes/origin/main:a.txt")).toBe("committed");
  expect(existsSync(workspace)).toBe(false);
});

test("package caches are cleared once they pass the limit", async () => {
  const slot = fixture();
  slot.write(join(slot.homes.claude, ".npm", "package"), "x".repeat(64 * 1024));

  await cleanSlot({ ...slot, cacheLimitKb: 16 });

  expect(existsSync(join(slot.homes.claude, ".npm"))).toBe(false);
});

test("the slot gets its own copy of Flutter, which is kept between jobs", async () => {
  const slot = fixture();
  slot.write(join(slot.flutter, "bin", "flutter"), "tool");

  await prepareSlot(slot);
  await cleanSlot(slot);

  expect(readFileSync(join(slot.root, "flutter", "bin", "flutter"), "utf8")).toBe("tool");
});
