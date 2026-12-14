import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { runGit } from "../src/workspaces/local.ts";
import { resumeSavedWork } from "../src/workspaces/saved-work.ts";

const jobId = "abcdef12-3456-4789-8abc-def012345678";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const identity = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => runGit(cwd, args, { env: identity });

async function commit(cwd: string, file: string): Promise<string> {
  writeFileSync(join(cwd, file), randomUUID());
  await git(cwd, "add", "-A");
  await git(cwd, "commit", "-q", "-m", `feat: ${file}`);

  return git(cwd, "rev-parse", "HEAD");
}

/** A repository with one commit on main, and a helper that leaves a branch with one more commit on it. */
async function repository() {
  const root = mkdtempSync(join(tmpdir(), "factory-saved-"));
  roots.push(root);
  const path = join(root, "repo");
  await git(root, "init", "-q", "-b", "main", path);
  const base = await commit(path, "base.txt");

  async function branch(name: string, from = "main", at = path): Promise<string> {
    await git(at, "switch", "-q", "-c", name, from);
    const sha = await commit(at, `${name.split("/").pop()}.txt`);
    await git(at, "switch", "-q", "main");

    return sha;
  }

  return { root, path, base, branch };
}

test("finds the newest saved branch of this job and where it left the default branch", async () => {
  const f = await repository();
  await f.branch("feat/do-it-abcdef12");
  const second = await f.branch("feat/do-it-abcdef12-2");
  await f.branch("feat/other-99999999-7");
  await f.branch("feat/do-it-abcdef12-9-fix-3");

  await expect(resumeSavedWork({ repositoryPath: f.path }, jobId, f.base, false)).resolves.toEqual({
    commit: second,
    since: f.base,
    generation: expect.any(Number),
  });

  const sentBack = await f.branch("feat/do-it-abcdef12-r4", second);
  await expect(resumeSavedWork({ repositoryPath: f.path }, jobId, f.base, false)).resolves.toEqual({
    commit: sentBack,
    since: f.base,
    generation: expect.any(Number),
  });
});

test("the default branch having moved on does not matter; the earlier commits still count as the job's", async () => {
  const f = await repository();
  const saved = await f.branch("feat/do-it-abcdef12");
  const newer = await commit(f.path, "later.txt");

  await expect(resumeSavedWork({ repositoryPath: f.path }, jobId, newer, false)).resolves.toEqual({
    commit: saved,
    since: f.base,
    generation: expect.any(Number),
  });
});

test("saved work is used on top of a pull request only when it contains the pull request's commits", async () => {
  const f = await repository();
  const pull = await f.branch("feat/do-it-abcdef12");
  const onTop = await f.branch("feat/do-it-abcdef12-r2", pull);

  await expect(resumeSavedWork({ repositoryPath: f.path }, jobId, pull, true)).resolves.toEqual({
    commit: onTop,
    since: pull,
    generation: expect.any(Number),
  });

  // Someone else added to the pull request while this work never reached it: it must not be dropped in silence.
  const elsewhere = await f.branch("feat/pushed-by-someone", pull);
  await expect(resumeSavedWork({ repositoryPath: f.path }, jobId, elsewhere, true)).resolves.toMatchObject({
    commit: onTop,
    diverged: true,
  });
  // Once it is on the host, the pull request holds it and there is nothing to carry.
  await git(f.path, "update-ref", "refs/remotes/origin/feat/elsewhere", onTop);
  await expect(resumeSavedWork({ repositoryPath: f.path }, jobId, elsewhere, true)).resolves.toMatchObject({
    commit: elsewhere,
    since: elsewhere,
  });
});

test("fetches the branch the factory kept, by way of its own copy", async () => {
  const f = await repository();
  const mirror = join(f.root, "mirror.git");
  const kept = join(f.root, "kept.git");
  const slot = join(f.root, "slot");
  const work = join(f.root, "work");
  await git(f.root, "clone", "-q", "--bare", f.path, mirror);
  await git(f.root, "clone", "-q", mirror, slot);
  await git(f.root, "clone", "-q", mirror, work);
  const saved = await f.branch("feat/do-it-abcdef12", "origin/main", work);
  await git(f.root, "init", "-q", "--bare", kept);
  await git(kept, "fetch", "-q", work, "refs/heads/feat/do-it-abcdef12:refs/heads/feat/do-it-abcdef12");

  await expect(
    resumeSavedWork({ repositoryPath: slot, mirrorPath: mirror, keptPath: kept }, jobId, f.base, false),
  ).resolves.toEqual({ commit: saved, since: f.base, generation: expect.any(Number) });
  await expect(git(slot, "cat-file", "-t", saved)).resolves.toBe("commit");
  // Later jobs in this slot are cloned from the factory's copy, so nothing of this one stays in it.
  await expect(git(mirror, "for-each-ref", "refs/factory")).resolves.toBe("");
});

test("nothing saved, or nowhere to look, gives nothing", async () => {
  const f = await repository();

  await expect(resumeSavedWork({ repositoryPath: f.path }, jobId, f.base, false)).resolves.toBeUndefined();
  await expect(
    resumeSavedWork({ repositoryPath: join(f.root, "none"), keptPath: join(f.root, "no.git") }, jobId, f.base, false),
  ).resolves.toBeUndefined();
});

test("saved work that cannot be read is an error, not a reason to start again", async () => {
  const f = await repository();
  await f.branch("feat/do-it-abcdef12");

  await expect(resumeSavedWork({ repositoryPath: f.path }, jobId, "c".repeat(40), false)).rejects.toThrow();
});
