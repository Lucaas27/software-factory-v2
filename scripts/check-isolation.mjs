#!/usr/bin/env node
// Checks, inside the built image, that what runs as the agent user cannot reach the factory's files, and that the
// factory can still start, feed, stop and read what runs there. Run it with:
//   docker compose exec -T worker node scripts/check-isolation.mjs
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const {
  agentDirectory,
  agentPathExists,
  asAgent,
  listAgentFiles,
  makeAgentDirectories,
  readAgentBytes,
  removeAgentPath,
  runAgentCommand,
  writeAgentFile,
} = await import("../src/agents/agent-user.ts");
const { slotPaths } = await import("../src/agents/slots.ts");
const { cleanSlot, prepareSlot } = await import("../src/workers/slot.ts");
const { startSupervisedCommand } = await import("../src/agents/runner.ts");
const { createLocalWorkspace, runGit } = await import("../src/workspaces/local.ts");

const dataDir = process.env.FACTORY_DATA_DIR ?? "/data";
const root = agentDirectory();
let failed = 0;

function check(name, ok) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  failed += ok ? 0 : 1;
}

// The last two slots, which only jobs running 31 at once would reach, so a check never stops someone's job.
async function checkSlots() {
  const one = slotPaths(31);
  const other = slotPaths(32);

  if (!one || !other) {
    check("job slots are configured", false);
    return;
  }

  const as = (slot, script) =>
    runAgentCommand(slot.root, "/bin/sh", ["-c", script]).then(
      (output) => ({ ok: true, out: output.toString() }),
      () => ({ ok: false, out: "" }),
    );
  const temporary = join("/agent/shared", `check-${randomUUID()}`);
  const homes = (root) => ({
    claude: join(root, "home", "claude"),
    codex: join(root, "home", "codex"),
    copilot: join(root, "home", "copilot"),
  });
  const spec = {
    root: one.root,
    homes: homes(one.root),
    masterHomes: homes(join(temporary, "sign-ins")),
    kept: join(temporary, "kept"),
    claim: join(temporary, "claim.json"),
    mirrors: join(one.shared, "mirrors"),
    flutter: join(temporary, "no-flutter"),
  };
  const secret = join(one.root, "tmp", "secret");
  const mirrored = join(one.shared, "check");

  try {
    await cleanSlot(spec);
    await prepareSlot(spec, { repository: ["github", "check", "app"], workspace: "check" });
    writeFileSync(mirrored, "mirror", { mode: 0o640 });
    await as(one, `printf slot-only > ${secret}`);
    check(
      "a slot can read all of Flutter, and change none of it",
      !existsSync("/opt/flutter") ||
        (await as(one, "! find /opt/flutter ! -type l \\( ! -readable -o -writable \\) | grep -q .")).ok,
    );
    check("a slot reads its own files and copies", (await as(one, `cat ${secret} ${mirrored}`)).ok);
    check("a slot cannot read another's files", !(await as(other, `cat ${secret}`)).ok);
    check("a slot cannot read another's copies of repositories", !(await as(other, `cat ${mirrored}`)).ok);
    check("a slot cannot read the agent user's folder", !(await as(one, `ls ${root} >/dev/null`)).ok);
    check("the factory can read a slot's files", readFileSync(secret, "utf8") === "slot-only");
    // Where a job's pass to the gateway is written.
    const connection = join(one.root, "tmp", "mcp.json");
    await writeAgentFile(connection, "pass");
    check("a slot reads its own connection file", (await as(one, `cat ${connection}`)).ok);
    check("a slot cannot read another's connection file", !(await as(other, `cat ${connection}`)).ok);
    await as(one, `chmod 777 ${one.root} ${one.root}/tmp; chmod 777 ${join(one.root, "..")}; chmod 666 ${secret}`);
    check("a slot cannot open its folder to another", !(await as(other, `cat ${secret}`)).ok);
    await as(one, "touch /run/lock/check-slot /tmp/check-slot");

    const started = await as(one, "setsid sleep 900 >/dev/null 2>&1 & echo $!");
    const pid = Number(started.out.trim());
    check("a process was left running in the slot", existsSync(`/proc/${pid}`));
    check("a slot cannot read another's environment", !(await as(other, `cat /proc/${pid}/environ`)).ok);

    const repository = join(one.root, "repositories", "github", "check", "app");
    const workspaces = join(one.root, "workspaces", "github", "check", "app");
    await makeAgentDirectories(repository, workspaces);
    await runGit(repository, ["init", "-q", "-b", "main"]);
    await runGit(repository, ["commit", "-q", "--allow-empty", "-m", "chore: start"], {
      env: { GIT_AUTHOR_NAME: "c", GIT_AUTHOR_EMAIL: "c@x", GIT_COMMITTER_NAME: "c", GIT_COMMITTER_EMAIL: "c@x" },
    });
    const commit = await runGit(repository, ["rev-parse", "HEAD"]);
    const workspace = await createLocalWorkspace(
      { repositoryPath: repository, workspaceRoot: workspaces },
      { jobId: "check", branch: "chore/check", commit },
    );
    await writeAgentFile(join(workspace.path, "left"), "not committed");

    await cleanSlot(spec);
    check("cleaning stops what the slot left running", !existsSync(`/proc/${pid}`));
    check("cleaning removes the slot's files", !existsSync(secret) && !existsSync(workspaces));
    check(
      "cleaning removes what it left in shared folders",
      !existsSync("/run/lock/check-slot") && !existsSync("/tmp/check-slot"),
    );
    const kept = join(spec.kept, "github", "check", "app.git");
    check(
      "the job's branch and loose work are kept by the factory",
      (await runGit(kept, ["show", "chore/check:left"])) === "not committed",
    );
  } finally {
    await cleanSlot(spec);
    rmSync(mirrored, { force: true });
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (!root) {
  console.error("No agent user is configured here.");
  process.exit(1);
}

const scratch = join(root, "tmp", `check-${randomUUID()}`);
const canary = join(dataDir, `check-${randomUUID()}`);
const env = { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, SEEN: "yes" };
const agent = async (script, extra = {}) => {
  const run = await startSupervisedCommand({
    executable: "/bin/sh",
    args: ["-c", script],
    cwd: scratch,
    env,
    timeoutMs: 20_000,
    maxOutputBytes: 1024 * 1024,
    ...extra,
  });

  return { ...(await run.completion) };
};

try {
  writeFileSync(canary, "factory-only", { mode: 0o644 });
  await makeAgentDirectories(scratch);

  const who = await agent('id -un; echo "$SEEN $TMPDIR"');
  check("commands run as the agent user", who.stdout.startsWith(`${process.env.FACTORY_AGENT_USER}\n`));
  check("the environment, TMPDIR included, reaches them", who.stdout.includes(`yes ${scratch}`));

  for (const path of [canary, join(dataDir, "secret.key"), join(dataDir, "factory.sqlite")]) {
    if (existsSync(path)) {
      check(`cannot read ${path}`, (await agent(`cat ${path} >/dev/null 2>&1`)).code !== 0);
      check(`cannot change ${path}`, (await agent(`: >> ${path} 2>/dev/null`)).code !== 0);
    }
  }

  check("cannot list the data folder", (await agent(`ls ${dataDir} >/dev/null 2>&1`)).code !== 0);
  check(
    "cannot read the factory processes' environment",
    (await agent(`cat /proc/1/environ /proc/${process.pid}/environ >/dev/null 2>&1`)).code !== 0,
  );
  check("cannot become root or the factory's user", (await agent("sudo -n true 2>/dev/null")).code !== 0);
  check("cannot change the commit hook's folder", (await agent("touch /agent/shared/x 2>/dev/null")).code !== 0);

  await agent(`ln -s ${canary} ${scratch}/link`);
  check(
    "a link it leaves gives the factory nothing",
    (await readAgentBytes(join(scratch, "link"), 1000)) === undefined,
  );
  await agent(`printf hello > ${scratch}/answer`);
  check("the factory can read its files", String(await readAgentBytes(join(scratch, "answer"), 1000)) === "hello");
  check("the factory can list its files", (await listAgentFiles(scratch)).includes("answer"));

  await writeAgentFile(join(scratch, "written"), "from the factory");
  check(
    "the factory's writes there are the agent's",
    (await agent(`cat ${scratch}/written`)).stdout === "from the factory",
  );

  // A process left in the background has to die with its group.
  const marker = `sleep ${600 + Math.floor(Math.random() * 300)}`;
  await agent(`${marker} >/dev/null 2>&1 & echo started`);
  const left = execFileSync("sh", ["-c", "cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' '"]).toString();
  check("background processes are stopped with the run", !left.includes(marker));

  // A tool's private folder must still be looked into, or the worker could not start.
  await agent(`mkdir -p -m 700 ${scratch}/.config/gh`);
  check("finds a login in a folder only the agent may open", await agentPathExists(join(scratch, ".config/gh")));

  const repository = join(scratch, "repository");
  const workspaces = join(scratch, "workspaces");
  await makeAgentDirectories(repository, workspaces);
  await runGit(repository, ["init", "-q", "-b", "main"]);
  await runGit(repository, ["commit", "-q", "--allow-empty", "-m", "chore: start"], {
    env: { GIT_AUTHOR_NAME: "c", GIT_AUTHOR_EMAIL: "c@x", GIT_COMMITTER_NAME: "c", GIT_COMMITTER_EMAIL: "c@x" },
  });
  const commit = await runGit(repository, ["rev-parse", "HEAD"]);
  const workspace = await createLocalWorkspace(
    { repositoryPath: repository, workspaceRoot: workspaces },
    { jobId: "check", branch: "check", commit },
  );
  check("the factory can make a workspace", existsSync(join(workspace.path, ".git")));

  // A Git setting that runs a command must run it as the agent, not as the factory.
  const proof = join(scratch, "who");
  await runGit(workspace.path, ["config", "core.fsmonitor", `id -un > ${proof};`]);
  await runGit(workspace.path, ["status", "--porcelain"]).catch(() => {});
  check(
    "a program named by a repository's settings runs as the agent",
    String(await readAgentBytes(proof, 100)).trim() === process.env.FACTORY_AGENT_USER,
  );

  // The factory's own copy takes commits from a bundle the agent's side wrote.
  const mirror = join("/agent/shared", `check-${randomUUID()}.git`);
  mkdirSync(mirror);

  try {
    await runGit(mirror, ["init", "-q", "--bare"]);
    const bundle = join(scratch, "push.bundle");
    await runGit(workspace.path, ["bundle", "create", bundle, "HEAD"]);
    await runGit(mirror, ["fetch", "--quiet", bundle, "+HEAD:refs/factory/check"]);
    check(
      "the factory can take the commits into its own copy",
      (await runGit(mirror, ["rev-parse", "refs/factory/check"])) === commit,
    );
    const clone = asAgent("git", ["clone", "-q", "--no-hardlinks", mirror, join(scratch, "clone")], env);
    execFileSync(clone.executable, clone.args, {
      cwd: scratch,
      env: { ...env, GIT_CONFIG_GLOBAL: process.env.FACTORY_AGENT_GITCONFIG },
    });
    check("the agent can fill a checkout from the factory's copy", existsSync(join(scratch, "clone", ".git")));
  } finally {
    rmSync(mirror, { recursive: true, force: true });
  }

  await checkSlots();
} catch (error) {
  check(`no unexpected error (${String(error?.message ?? error)} ${String(error?.cause?.stderr ?? "")})`, false);
} finally {
  rmSync(canary, { force: true });
  await removeAgentPath(scratch);
}

process.exit(failed ? 1 : 0);
