import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { homeProblems, repositoryConfigProblems } from "../src/workers/isolation.ts";

const roots: string[] = [];

async function root() {
  const path = await mkdtemp(join(tmpdir(), "factory-isolation-"));
  roots.push(path);
  return path;
}

afterEach(async () => {
  for (const path of roots.splice(0)) {
    await rm(path, { recursive: true, force: true });
  }
});

test("a clean, separate HOME passes", async () => {
  const home = await root();

  expect(await homeProblems("The agent", home, ["/somewhere/else"])).toEqual([]);
});

test("the account's real home, a missing directory and known login files are refused", async () => {
  const home = await root();

  expect(await homeProblems("The agent", home, [home])).toEqual([
    "The agent HOME is the account's real home directory. Use a separate, empty directory.",
  ]);
  expect(await homeProblems("The agent", join(home, "missing"), [])).toEqual([
    `The agent HOME ${join(home, "missing")} does not exist. Create it first; the worker does not.`,
  ]);

  await mkdir(join(home, ".config", "gh"), { recursive: true });
  await writeFile(join(home, ".netrc"), "machine x");
  await mkdir(join(home, ".ssh"));
  const problems = await homeProblems("The verifier", home, []);

  expect(problems.map((problem) => problem.match(/contains (\S+),/)?.[1]).sort()).toEqual([
    ".config/gh",
    ".netrc",
    ".ssh",
  ]);
});

test("repository config that carries credentials is named without its values", () => {
  const listing =
    [
      "core.bare\nfalse",
      "remote.origin.url\nhttps://x-access-token@github.com/a/b.git",
      "remote.backup.url\nssh://deploy:hunter2@host/repo",
      "remote.safe.url\nhttps://github.com/a/b.git",
      "remote.ssh.url\nssh://git@github.com/a/b.git",
      "remote.scp.url\ngit@github.com:a/b.git",
      "credential.helper\nstore",
      "user.name\nA",
    ].join("\0") + "\0";
  const problems = repositoryConfigProblems(listing);

  expect(problems.sort()).toEqual(["credential.helper", "remote.backup.url", "remote.origin.url"]);
  expect(JSON.stringify(problems)).not.toMatch(/hunter2|x-access-token/);
});
