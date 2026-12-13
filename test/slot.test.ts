import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { NEW_PROJECT_ID } from "../src/goals/new-project.ts";
import { cleanSlot, prepareSlot, type SlotSpec, slotClaim } from "../src/workers/slot.ts";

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
    claim: join(base, "kept", "claims", "agent1.json"),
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
  await prepareSlot(slot, { repository: ["github", "acme", "app"], workspace: "job-1" });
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
  // A folder the job made up, to put a branch among another repository's.
  const forged = join(slot.root, "workspaces", "github", "acme", "other", "job-1");
  mkdirSync(forged, { recursive: true });
  git(forged, "init", "-q", "-b", "feat/forged");
  git(forged, "commit", "-q", "--allow-empty", "-m", "forged");

  await cleanSlot(slot);

  const kept = join(slot.kept, "github", "acme", "app.git");
  expect(git(kept, "show", "feat/kept-1234abcd-1:b.txt")).toBe("not committed");
  expect(git(kept, "show", "refs/remotes/origin/main:a.txt")).toBe("committed");
  expect(existsSync(workspace)).toBe(false);
  expect(existsSync(join(slot.kept, "github", "acme", "other.git"))).toBe(false);
});

test("package caches are cleared once they pass the limit", async () => {
  const slot = fixture();
  slot.write(join(slot.homes.claude, ".npm", "package"), "x".repeat(64 * 1024));

  await cleanSlot({ ...slot, cacheLimitKb: 16 });

  expect(existsSync(join(slot.homes.claude, ".npm"))).toBe(false);
});

test("a job gets a light copy of Flutter that shares the large parts and is gone after it", async () => {
  const slot = fixture();
  slot.write(join(slot.flutter, "bin", "flutter"), "tool");
  slot.write(join(slot.flutter, "bin", "cache", "dart-sdk", "version"), "3");
  slot.write(join(slot.flutter, "bin", "cache", "artifacts", "engine", "lib"), "engine");
  slot.write(join(slot.flutter, "bin", "cache", "artifacts", "fonts"), "fonts");
  const copy = join(slot.root, "flutter");

  // Nothing is copied while the slot waits for a job.
  await prepareSlot(slot);
  expect(existsSync(copy)).toBe(false);

  await prepareSlot(slot, { repository: [], workspace: "job-1" });
  expect(lstatSync(join(copy, "bin", "flutter")).isFile()).toBe(true);
  expect(lstatSync(join(copy, "bin", "cache", "artifacts", "fonts")).isFile()).toBe(true);
  for (const shared of [join("bin", "cache", "dart-sdk"), join("bin", "cache", "artifacts", "engine")]) {
    expect(readlinkSync(join(copy, shared))).toBe(join(slot.flutter, shared));
  }

  await cleanSlot(slot);

  expect(existsSync(copy)).toBe(false);
  expect(readFileSync(join(slot.flutter, "bin", "cache", "dart-sdk", "version"), "utf8")).toBe("3");
});

test("a claim names the workspace the worker makes for the job", () => {
  const repository = { provider: "github" as const, owner: "acme", name: "app" };
  expect(slotClaim({ id: "j", repositoryId: "r" }, 2, repository)).toEqual({
    repository: ["github", "acme", "app"],
    workspace: "j-2",
  });
  expect(slotClaim({ id: "j", repositoryId: NEW_PROJECT_ID }, 1, undefined).repository).toEqual(["new-project"]);
  expect(slotClaim({ id: "j", repositoryId: "r" }, 1, undefined).repository).toEqual([]);
});

test("folders a job locked do not stop the slot from being cleaned", async () => {
  const slot = fixture();
  const locked = join(slot.root, "workspaces", "github", "locked");
  slot.write(join(locked, "x"), "x");
  chmodSync(locked, 0o000);

  await cleanSlot(slot);

  expect(existsSync(join(slot.root, "workspaces"))).toBe(false);
});

test("what is kept between jobs cannot be written by others or run as its owner", async () => {
  const slot = fixture();
  const cached = join(slot.homes.claude, ".cache", "tool");
  slot.write(cached, "x");
  chmodSync(cached, 0o6777);
  chmodSync(slot.root, 0o777);

  await cleanSlot(slot);

  expect(statSync(cached).mode & 0o6022).toBe(0);
  expect(statSync(slot.root).mode & 0o022).toBe(0);
});

test("a sign-in dated in the future is not copied back", async () => {
  const slot = fixture();
  const master = join(slot.masterHomes.codex, ".codex", "auth.json");
  slot.write(master, codexSignIn("2026-01-02T00:00:00Z"));
  await prepareSlot(slot);
  slot.write(join(slot.homes.codex, ".codex", "auth.json"), codexSignIn("2999-01-01T00:00:00Z", "me", "forged"));
  const claude = join(slot.masterHomes.claude, ".claude", ".credentials.json");
  const signIn = (expiresAt: number) => JSON.stringify({ claudeAiOauth: { expiresAt } });
  slot.write(claude, signIn(1));
  slot.write(join(slot.homes.claude, ".claude", ".credentials.json"), signIn(Date.now() + 30 * 86_400_000));

  await cleanSlot(slot);

  expect(readFileSync(master, "utf8")).toBe(codexSignIn("2026-01-02T00:00:00Z"));
  expect(readFileSync(claude, "utf8")).toBe(signIn(1));
});

test("a slot that cannot be cleaned says which and why", async () => {
  const slot = fixture();
  const master = join(slot.masterHomes.codex, ".codex", "auth.json");
  slot.write(master, codexSignIn("2026-01-02T00:00:00Z"));
  await prepareSlot(slot);
  slot.write(join(slot.homes.codex, ".codex", "auth.json"), codexSignIn("2026-01-03T00:00:00Z"));
  chmodSync(master, 0o400);

  await expect(cleanSlot(slot)).rejects.toThrow(/^Slot slot could not be cleaned: .*EACCES/);
});
