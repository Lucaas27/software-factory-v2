import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { agentGitEnvironment, installCommitHooks } from "../src/delivery/commit-hook.ts";
import {
  branchName,
  commitMessageProblems,
  parseHeader,
  pullRequestTitle,
  stripAttribution,
} from "../src/delivery/conventional.ts";

const job = { id: "1a2b3c4d-0000-4000-8000-000000000000", title: "Add the Login page!", changeType: "feat" as const };

test("branches are typed, slugged and unique per attempt", () => {
  expect(branchName(job, 1)).toBe("feat/add-the-login-page-1a2b3c4d");
  expect(branchName(job, 3)).toBe("feat/add-the-login-page-1a2b3c4d-3");
  expect(branchName({ ...job, title: "???", changeType: "fix" }, 1)).toBe("fix/change-1a2b3c4d");
  expect(branchName({ ...job, title: "x".repeat(300) }, 1).length).toBeLessThan(70);
});

test("pull request titles are valid commit headers", () => {
  expect(pullRequestTitle(job)).toBe("feat: Add the Login page!");
  expect(pullRequestTitle({ title: "fix(api): handle empty body", changeType: "feat" })).toBe(
    "fix(api): handle empty body",
  );
  expect(parseHeader(pullRequestTitle({ title: "y".repeat(500), changeType: "chore" }))).not.toBeNull();
  expect(pullRequestTitle({ title: "  spaced\n out  ", changeType: "docs" })).toBe("docs: spaced out");
});

test("commit messages must be conventional and unattributed", () => {
  expect(commitMessageProblems("feat: add thing\n\nBody text.")).toEqual([]);
  expect(commitMessageProblems("feat(ui)!: break things")).toEqual([]);
  expect(commitMessageProblems("Merge branch 'x' into y")).toEqual([]);
  expect(commitMessageProblems("Added a thing")).toHaveLength(1);
  expect(commitMessageProblems("feat:no space")).toHaveLength(1);
  expect(commitMessageProblems("feat: ok\n\nCo-Authored-By: Claude <noreply@anthropic.com>")).toHaveLength(1);
  expect(
    commitMessageProblems("feat: ok\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)"),
  ).toHaveLength(1);
  // A human co-author is allowed.
  expect(commitMessageProblems("feat: ok\n\nCo-authored-by: Dana <dana@example.com>")).toEqual([]);
});

test("attribution lines are stripped without touching the rest", () => {
  const message = "feat: ok\n\nBody.\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nClaude-Session: https://x/y\n";

  expect(stripAttribution(message)).toBe("feat: ok\n\nBody.\n");
});

test("the installed commit-msg hook strips attribution and rejects bad headers in real git", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-hook-"));
  const repo = join(root, "repo");
  const hooks = await installCommitHooks(join(root, "parent-missing-ok"));
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    PATH: process.env.PATH ?? "",
    HOME: root,
    ...agentGitEnvironment(hooks, { name: "Dana", email: "dana@example.com" }),
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });

  expect(statSync(join(hooks, "commit-msg")).mode & 0o111).not.toBe(0);
  execFileSync("git", ["init", "-q", repo], { env });
  writeFileSync(join(repo, "a.txt"), "a");
  git("add", "a.txt");
  expect(() => git("commit", "-q", "-m", "added a file")).toThrow();

  git("commit", "-q", "-m", "feat: add a file\n\nCo-Authored-By: Claude <noreply@anthropic.com>");
  const message = git("log", "-1", "--format=%B").trim();

  expect(message).toBe("feat: add a file");
  expect(git("log", "-1", "--format=%an <%ae>").trim()).toBe("Dana <dana@example.com>");
  expect(readFileSync(join(hooks, "commit-msg"), "utf8")).toContain("commit-msg-hook.ts");
});
