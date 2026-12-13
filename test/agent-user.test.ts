// The parts of running agents as their own user that can be checked without a second user. The rest runs against the
// built image: scripts/check-isolation.mjs.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { agentUserFor, asAgent, inAgentDirectory } from "../src/agents/agent-user.ts";
import { slotPaths } from "../src/agents/slots.ts";
import { deliverWork } from "../src/delivery/publish.ts";
import { localRepositories } from "../src/workers/local-repositories.ts";
import { runGit } from "../src/workspaces/local.ts";

afterEach(() => vi.unstubAllEnvs());

const separate = (directory: string) => {
  vi.stubEnv("FACTORY_AGENT_USER", "agent");
  vi.stubEnv("FACTORY_AGENT_DIR", directory);
};

test("without an agent user, commands run as they are", () => {
  vi.stubEnv("FACTORY_AGENT_USER", "");

  expect(asAgent("git", ["status"])).toEqual({ executable: "git", args: ["status"] });
  expect(inAgentDirectory("/anywhere")).toBe(false);
});

test("with one, commands go through sudo and keep TMPDIR, which the loader would drop", () => {
  separate("/agent/work");

  expect(asAgent("git", ["status"], { TMPDIR: "/agent/work/tmp" } as unknown as NodeJS.ProcessEnv)).toEqual({
    executable: "/usr/bin/sudo",
    args: ["-n", "-u", "agent", "--", "/usr/bin/env", "TMPDIR=/agent/work/tmp", "git", "status"],
  });
  expect(inAgentDirectory("/agent/work/repositories/a")).toBe(true);
  expect(inAgentDirectory("/agent/work/../shared")).toBe(false);
  expect(inAgentDirectory("/agent/workshop")).toBe(false);
});

test("a command in a slot's folder runs as that slot's user", () => {
  separate("/agent/work");
  vi.stubEnv("FACTORY_AGENT_SLOTS_DIR", "/agent/slots");
  vi.stubEnv("FACTORY_SHARED_DIR", "/agent/shared");
  const userOf = (run: { args: string[] }) => run.args[2];

  expect(agentUserFor("/agent/slots/agent2/workspaces/x")).toBe("agent2");
  expect(agentUserFor("/agent/slots/agent2/../agent3/x")).toBe("agent3");
  expect(agentUserFor("/agent/slots/other/x")).toBe("agent");
  expect(agentUserFor("/agent/slots/agent33/x")).toBe("agent");
  const env = { HOME: "/agent/slots/agent1/home/git" } as unknown as NodeJS.ProcessEnv;
  expect(userOf(asAgent("git", ["status"], env))).toBe("agent1");
  // The folder worked in decides, whatever HOME says.
  expect(userOf(asAgent("git", ["status"], env, "/agent/slots/agent4/repositories"))).toBe("agent4");
  expect(userOf(asAgent("git", ["status"]))).toBe("agent");
  expect(inAgentDirectory("/agent/slots/agent1/tmp")).toBe(true);
  expect(slotPaths(3)).toEqual({ user: "agent3", root: "/agent/slots/agent3/work", shared: "/agent/shared/agent3" });
});

test("without slots configured there are none", () => {
  separate("/agent/work");

  expect(slotPaths(1)).toBeUndefined();
  expect(inAgentDirectory("/agent/slots/agent1/tmp")).toBe(false);
});

test("a publishing token is never used in a folder agents can change", async () => {
  separate("/agent/work");

  await expect(runGit("/agent/work/x", ["push"], { env: { FACTORY_PUSH_TOKEN: "t" } })).rejects.toThrow(
    "publishing token",
  );
});

function temporary() {
  const root = mkdtempSync(join(tmpdir(), "factory-outbox-"));
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    PATH: process.env.PATH ?? "",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

  return { root, git };
}

test("work is pushed from the factory's copy, never from the agent's checkout", async () => {
  const { root, git } = temporary();

  try {
    const [checkout, mirror, remote] = ["checkout", "mirror.git", "remote.git"].map((name) => join(root, name));
    git(root, "init", "-q", "-b", "main", checkout!);
    writeFileSync(join(checkout!, "a.txt"), "a");
    git(checkout!, "add", "-A");
    git(checkout!, "commit", "-q", "-m", "chore: start");
    const commit = git(checkout!, "rev-parse", "HEAD");
    git(root, "clone", "-q", "--bare", checkout!, mirror!);
    git(root, "init", "-q", "--bare", remote!);
    writeFileSync(join(checkout!, "b.txt"), "b");

    const pushedFrom: string[] = [];
    const report = await deliverWork({
      job: { id: "11111111-1111-4111-8111-111111111111", title: "Add b", description: "", changeType: "feat" },
      generation: 1,
      workspace: { path: checkout!, branch: "feat/b", commit },
      target: { provider: "github", owner: "acme", name: "app", defaultBranch: "main" },
      mode: "open_pr",
      token: "the-token",
      askpass: "/x",
      identity: { name: "t", email: "t@example.com" },
      outbox: { repository: mirror!, bundlePath: join(root, "push.bundle") },
      git: async (cwd, args, options) => {
        if (args[0] === "push") {
          pushedFrom.push(cwd);
        }

        return runGit(
          cwd,
          args.map((arg) => (arg.startsWith("https://") ? remote! : arg)),
          options,
        );
      },
      fetcher: vi.fn(async () =>
        Response.json({ number: 1, html_url: "https://github.com/acme/app/pull/1", head: { sha: "a".repeat(40) } }),
      ) as unknown as typeof fetch,
    });

    expect(report.status).toBe("pull_request_open");
    expect(pushedFrom).toEqual([mirror]);
    expect(git(remote!, "log", "-1", "--format=%s", "feat/b")).toBe("feat: Add b");
    expect(git(mirror!, "for-each-ref", "refs/factory")).toContain("refs/factory/");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the token is only given to Git in the factory's copy of a repository", async () => {
  const { root } = temporary();

  try {
    const calls: { cwd: string; command: string; token: string | undefined }[] = [];
    const resolve = localRepositories({
      reposDir: join(root, "work", "repositories"),
      workspacesDir: join(root, "work", "workspaces"),
      mirrorsDir: join(root, "shared", "mirrors"),
      hooksDir: join(root, "shared"),
      gitEnvironment: { PATH: "/usr/bin" },
      tokens: { github: "the-token" },
      git: async (args, cwd, env) => {
        calls.push({ cwd: cwd ?? "", command: args[0]!, token: env.FACTORY_PUSH_TOKEN });

        // Nothing exists yet, so both copies are cloned.
        if (args[1] === "--git-dir") {
          throw new Error("not a repository");
        }

        return "b".repeat(40);
      },
    });

    const prepared = await resolve({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });

    expect(prepared?.mirrorPath).toBe(join(root, "shared", "mirrors", "github", "acme", "app.git"));
    expect(prepared?.baseCommit).toBe("b".repeat(40));
    const withToken = calls.filter((call) => call.token);
    expect(withToken.length).toBeGreaterThan(0);
    expect(withToken.every((call) => call.cwd.startsWith(join(root, "shared")))).toBe(true);
    expect(calls.some((call) => call.cwd.startsWith(join(root, "work")))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
