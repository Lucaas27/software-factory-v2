import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createAdminApi } from "../src/server/admin/api.ts";
import { cleanPath, maxFileBytes, SourcePathError, sourceBrowser } from "../src/source/browse.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SettingsStore } from "../src/storage/settings.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const target = { provider: "github" as const, owner: "acme", name: "app", defaultBranch: "main" };
let root: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
    } as unknown as NodeJS.ProcessEnv,
  }).toString();
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "factory-source-"));
  const repo = join(root, "repositories", "github", "acme", "app");
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "# App\n");
  writeFileSync(join(repo, "src", "index.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "logo.bin"), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(repo, "big.txt"), "x".repeat(maxFileBytes + 1));
  symlinkSync("README.md", join(repo, "link"));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(repo, "checkout", "-q", "-b", "feat/1-export");
  writeFileSync(join(repo, "src", "export.ts"), "export const csv = true;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "feat: export");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("paths must stay inside the repository", () => {
  expect(cleanPath("src/index.ts/")).toBe("src/index.ts");
  for (const bad of ["/etc/passwd", "../x", "src/../../x", "a//b", "a\\b", "a/./b", "x\u0000"]) {
    expect(() => cleanPath(bad)).toThrow(SourcePathError);
  }
});

test("browses folders, files and job branches of the worker's checkout", async () => {
  const browser = sourceBrowser({ root });
  const top = await browser.view(target, {});
  if (!top.available) throw new Error(top.reason);
  expect(top.branch).toBe("main");
  expect(top.branches.map((branch) => [branch.name, branch.kind])).toEqual([
    ["main", "default"],
    ["feat/1-export", "job"],
  ]);
  expect(top.entries?.map((entry) => [entry.name, entry.type])).toEqual([
    ["src", "dir"],
    ["big.txt", "file"],
    ["link", "link"],
    ["logo.bin", "file"],
    ["README.md", "file"],
  ]);

  const folder = await browser.view(target, { branch: "feat/1-export", path: "src" });
  expect(folder.available && folder.entries?.map((entry) => entry.path)).toEqual(["src/export.ts", "src/index.ts"]);
  const file = await browser.view(target, { branch: "feat/1-export", path: "src/export.ts" });
  expect(file.available && file.file).toMatchObject({ text: "export const csv = true;\n", binary: false });
  expect(await browser.view(target, { path: "logo.bin" })).toMatchObject({ file: { binary: true, text: null } });
  expect(await browser.view(target, { path: "big.txt" })).toMatchObject({ file: { tooLarge: true, text: null } });
  expect(await browser.view(target, { path: "link" })).toMatchObject({ file: { text: null } });

  await expect(browser.view(target, { path: "src/export.ts" })).rejects.toThrow(SourcePathError);
  await expect(browser.view(target, { branch: "nope" })).rejects.toThrow(SourcePathError);
  await expect(browser.view(target, { path: "../../../etc/passwd" })).rejects.toThrow(SourcePathError);
  expect(await browser.view({ ...target, name: "other" }, {})).toMatchObject({ available: false });
  expect(await sourceBrowser({ root: null }).view(target, {})).toMatchObject({ available: false });
});

test("lists job branches the factory kept from job slots, with the default branch of the newest fetch", async () => {
  const kept = mkdtempSync(join(tmpdir(), "factory-kept-"));
  const bare = join(kept, "github", "acme", "app.git");
  const work = join(kept, "work");
  mkdirSync(bare, { recursive: true });
  mkdirSync(work);
  git(bare, "init", "-q", "--bare");
  git(work, "init", "-q", "-b", "main");
  writeFileSync(join(work, "new.txt"), "newer\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "newer default");
  git(work, "push", "-q", bare, "HEAD:refs/remotes/origin/main");
  git(work, "checkout", "-q", "-b", "fix/2-slot");
  writeFileSync(join(work, "slot.txt"), "from a slot\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "fix: slot");
  git(work, "push", "-q", bare, "HEAD:refs/heads/fix/2-slot");
  writeFileSync(join(bare, "FETCH_HEAD"), "");

  const browser = sourceBrowser({ root, keptRoot: kept });
  const top = await browser.view(target, {});
  if (!top.available) throw new Error(top.reason);
  expect(top.branches.map((branch) => branch.name).sort()).toEqual(["feat/1-export", "fix/2-slot", "main"]);
  expect(top.branches[0]).toMatchObject({ name: "main", kind: "default" });
  expect(top.entries?.map((entry) => entry.name)).toEqual(["new.txt"]);

  const old = await browser.view(target, { branch: "feat/1-export", path: "src/export.ts" });
  expect(old.available && old.file?.text).toBe("export const csv = true;\n");
  const fresh = await browser.view(target, { branch: "fix/2-slot", path: "slot.txt" });
  expect(fresh.available && fresh.file?.text).toBe("from a slot\n");

  const onlyKept = await sourceBrowser({ root: join(kept, "nothing"), keptRoot: kept }).view(target, {});
  expect(onlyKept.available && onlyKept.branch).toBe("main");
  rmSync(kept, { recursive: true, force: true });
});

test("the API answers for registered repositories only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-source-api-"));
  const path = join(dir, "factory.sqlite");
  const stores = {
    jobs: new JobStore(path),
    workers: new WorkerCredentialStore(path),
    repositories: new RepositoryStore(path),
    settings: new SettingsStore(path),
  };
  const admin = createAdminApi({
    auth: { authenticate: () => ({}), hasTrustedOrigin: () => true },
    ...stores,
    source: sourceBrowser({ root }),
    isIdempotencyConflict: () => false,
  });

  try {
    const repository = stores.repositories.ensure(target);
    const get = (id: string, search = "") =>
      admin("getSource", new Request(`https://f.example/api/v1/source/${id}${search}`), { id });
    expect((await get("6c686813-693d-40a6-a6cd-1834116037d7")).status).toBe(404);
    expect((await get(repository.id, "?path=..%2Fx")).status).toBe(404);
    expect((await get(repository.id, "?other=1")).status).toBe(400);
    const ok = await get(repository.id, "?path=README.md");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ available: true, file: { text: "# App\n" } });
  } finally {
    Object.values(stores).forEach((store) => store.close());
    rmSync(dir, { recursive: true, force: true });
  }
});
