// A slot is wiped after each job, so what one job left behind (processes, settings, shell profiles, files) is not there
// for the next. The job's branch and the sign-ins the CLI refreshed are copied out first.
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  agentPathExists,
  makeAgentDirectories,
  readAgentBytes,
  runAgentCommand,
  writeAgentFile,
} from "../agents/agent-user.ts";
import { slotUserOf } from "../agents/slots.ts";
import { NEW_PROJECT_ID } from "../goals/new-project.ts";
import { runGit } from "../workspaces/local.ts";

type Homes = Record<"claude" | "codex" | "copilot", string>;

export type SlotSpec = {
  /** The slot's folder; it belongs to the slot's user. */
  root: string;
  homes: Homes;
  /** Where the sign-ins made in Settings live. A job only ever works with a copy. */
  masterHomes: Homes;
  /** The factory's own copies of job branches. No agent can open it. */
  kept: string;
  /** The factory's note of the job this slot is working on. No agent can open it. */
  claim: string;
  /** The factory's copies of the repositories this slot works on. */
  mirrors: string;
  flutter: string;
  cacheLimitKb?: number;
};

// Other folders in a home hold settings, hooks or a shell profile that the next job would obey.
const caches = [".npm", ".pub-cache", ".cache"];
const defaultCacheLimitKb = 1024 * 1024;
// The large parts of Flutter that a job only reads. A job's copy links to the image's instead.
const sharedFlutter = ["bin/cache/dart-sdk", "bin/cache/artifacts/engine", ".git", "engine", "dev", "examples", "docs"];
const longMs = 10 * 60_000;
const maxSignInBytes = 256 * 1024;
// A date further ahead than a real refresh gives was made up, and would win over every real one.
const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;
const name = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const branchName = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

type Json = Record<string, unknown>;

/** Which folder of the slot's workspaces is the job's: the only one whose branch is kept. */
export type SlotClaim = { repository: string[]; workspace: string };

export function slotClaim(
  job: { id: string; repositoryId: string },
  generation: number,
  repository: { provider: string; owner: string; name: string } | undefined,
): SlotClaim {
  return {
    repository:
      job.repositoryId === NEW_PROJECT_ID
        ? ["new-project"]
        : repository
          ? [repository.provider, repository.owner, repository.name]
          : [],
    workspace: `${job.id}-${generation}`,
  };
}

function parse(bytes: Buffer | undefined): Json | undefined {
  try {
    const value: unknown = JSON.parse(String(bytes));

    return value && typeof value === "object" ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}

// Which sign-in files a slot gets. `newer` says whether the CLI refreshed the same sign-in during the job; files
// without it are copied in and never back.
const signIns: { home: keyof Homes; file: string; newer?: (slot: Json, master: Json) => boolean }[] = [
  {
    home: "codex",
    file: ".codex/auth.json",
    newer(slot, master) {
      const account = (value: Json) => (value.tokens as Json | undefined)?.account_id;
      const refreshed = (value: Json) => Date.parse(String(value.last_refresh));

      return (
        account(slot) !== undefined &&
        account(slot) === account(master) &&
        refreshed(slot) > refreshed(master) &&
        refreshed(slot) < Date.now() + 5 * minuteMs
      );
    },
  },
  {
    home: "claude",
    file: ".claude/.credentials.json",
    newer(slot, master) {
      const expires = (value: Json) => Number((value.claudeAiOauth as Json | undefined)?.expiresAt);

      return expires(slot) > expires(master) && expires(slot) < Date.now() + dayMs;
    },
  },
  { home: "copilot", file: ".copilot/config.json" },
  { home: "copilot", file: ".copilot/settings.json" },
];

/** Gets the slot ready: its folders, a copy of each sign-in and, for a claimed job, its own copy of Flutter. */
export async function prepareSlot(spec: SlotSpec, claim?: SlotClaim): Promise<void> {
  if (claim) {
    await mkdir(dirname(spec.claim), { recursive: true, mode: 0o700 });
    await writeFile(spec.claim, JSON.stringify(claim), { mode: 0o600 });
  }

  const { claude, codex, copilot } = spec.homes;
  await makeAgentDirectories(
    ...["verifier", "git"].map((home) => join(spec.root, "home", home)),
    ...["tmp", "repositories", "workspaces"].map((folder) => join(spec.root, folder)),
    join(claude, ".claude"),
    join(codex, ".codex"),
    join(copilot, ".copilot"),
  );

  for (const { home, file } of signIns) {
    const bytes = await readAgentBytes(join(spec.masterHomes[home], file), maxSignInBytes);

    if (bytes) {
      await writeAgentFile(join(spec.homes[home], file), bytes.toString("utf8"));
    }
  }

  if (claim) {
    await copyFlutter(spec);
  }
}

// Copies all but the shared parts, then links those. A pipe hides a failure of its first command, so that one leaves a
// file behind.
const copyFlutterScript = `set -eu
from=$1
to=$2
shift 2
rm -rf -- "$to" "$to.failed"
mkdir -- "$to"
excludes=
for part; do excludes="$excludes --exclude=./$part"; done
{ tar -C "$from" -cf - --anchored $excludes . || : > "$to.failed"; } | tar -C "$to" -xpf -
[ ! -e "$to.failed" ]
for part; do
  if [ -e "$from/$part" ]; then ln -s -- "$from/$part" "$to/$part"; fi
done
`;

/** A copy of Flutter for one job, made in a moment and small, as the parts it only reads stay the image's. */
async function copyFlutter(spec: SlotSpec): Promise<void> {
  const installed = await stat(spec.flutter).then(
    () => true,
    () => false,
  );

  if (installed) {
    await runAgentCommand(
      spec.root,
      "/bin/sh",
      ["-c", copyFlutterScript, "sh", spec.flutter, join(spec.root, "flutter"), ...sharedFlutter],
      undefined,
      longMs,
    );
  }
}

/**
 * Empties the slot after a job, or after a worker that stopped in the middle of one. It throws when the slot could
 * not be cleaned, and then it must not take another job.
 */
export async function cleanSlot(spec: SlotSpec): Promise<void> {
  try {
    await stopProcesses(spec.root);
    // A job can lock its own folders, which would stop the rest of the cleaning.
    await unlock(spec.root);
    await keepClaimedBranch(spec);
    // Git ran what the job's repository names, so anything that left running is stopped too.
    await stopProcesses(spec.root);
    await keepSignIns(spec);
    await removeTemporaryFiles(spec.root);
    await wipe(spec);
    await rm(spec.claim, { force: true });
  } catch (error) {
    // A failed command's message starts with the whole command; the reason is at its end.
    const reason = (error as Error).message.split("\n").filter(Boolean).slice(-2).join(" ").slice(-200);
    const slot = slotUserOf(spec.root) ?? basename(spec.root);
    throw new Error(`Slot ${slot} could not be cleaned: ${reason}`, { cause: error });
  }
}

async function unlock(root: string): Promise<void> {
  await runAgentCommand(
    root,
    "/bin/sh",
    ["-c", '[ ! -d "$1" ] || chmod -R u+rwX -- "$1"', "sh", root],
    undefined,
    longMs,
  );
}

/** Stops everything the slot's user runs, detached processes included. */
async function stopProcesses(root: string): Promise<void> {
  const user = slotUserOf(root);

  // Never outside a slot: it would stop everything the factory's own user runs.
  if (!user) {
    return;
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    // The shell that sends the signal is stopped by it too, so it always looks like a failure.
    await runAgentCommand(root, "/bin/sh", ["-c", "kill -s KILL -- -1"]).catch(() => {});
    const left = await runAgentCommand(undefined, "/bin/sh", [
      "-c",
      'find /proc -mindepth 1 -maxdepth 1 -name "[0-9]*" -user "$1" 2>/dev/null || true',
      "sh",
      user,
    ]);

    if (!left.toString().trim()) {
      return;
    }

    await new Promise((done) => setTimeout(done, 500));
  }

  throw new Error(`Processes of ${user} could not be stopped`);
}

/**
 * Copies the job's branch, with work it did not commit, to the factory, so it can still be browsed or pushed by hand.
 * A workspace Git cannot read is left out, so that it cannot stop the slot from being cleaned.
 */
async function keepClaimedBranch(spec: SlotSpec): Promise<void> {
  const claim = parse(await readFile(spec.claim).catch(() => undefined)) as SlotClaim | undefined;
  const repository = claim?.repository ?? [];

  if (!claim || !repository.length || !repository.every((part) => name.test(part)) || !name.test(claim.workspace)) {
    return;
  }

  const workspace = join(spec.root, "workspaces", ...repository, claim.workspace);

  if (!(await agentPathExists(join(workspace, ".git")))) {
    return;
  }

  const outbox = join(spec.root, "keep");
  await runAgentCommand(spec.root, "/bin/rm", ["-rf", "--", outbox]);
  await makeAgentDirectories(outbox);

  try {
    await keepBranch(spec, workspace, repository, join(outbox, "job.bundle"));
  } catch (error) {
    console.error(`The branch of ${repository.join("/")} could not be kept: ${(error as Error).message}`);
  }
}

async function keepBranch(spec: SlotSpec, workspace: string, repository: string[], bundle: string): Promise<void> {
  const git = (...args: string[]) =>
    runGit(workspace, ["-c", "core.fsmonitor=false", ...args], { timeoutMs: longMs, maxBuffer: 16 * 1024 * 1024 });
  const branch = await git("symbolic-ref", "--short", "HEAD");

  if (!branchName.test(branch)) {
    return;
  }

  if (await git("status", "--porcelain")) {
    await git("add", "-A");
    await git(
      "-c",
      "user.name=Software Factory",
      "-c",
      "user.email=factory@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--no-verify",
      "-m",
      "chore: keep uncommitted work",
    );
  }

  await git("bundle", "create", bundle, `refs/heads/${branch}`);

  const kept = `${join(spec.kept, ...repository)}.git`;
  await mkdir(spec.kept, { recursive: true, mode: 0o700 });
  await mkdir(kept, { recursive: true });
  await runGit(kept, ["init", "--quiet", "--bare"]);
  const fetch = (from: string, refspec: string) =>
    runGit(kept, ["fetch", "--quiet", "--no-tags", from, refspec], { timeoutMs: longMs });
  const mirror = `${join(spec.mirrors, ...repository)}.git`;

  // The default branch comes from the factory's own copy, which no job can have changed.
  if (
    await stat(mirror).then(
      () => true,
      () => false,
    )
  ) {
    await fetch(mirror, "+refs/heads/*:refs/remotes/origin/*");
  }

  // Not forced: a job cannot replace what was kept for another.
  await fetch(bundle, `refs/heads/${branch}:refs/heads/${branch}`);
}

/** Copies back a sign-in the CLI refreshed during the job, so Settings keeps working. */
async function keepSignIns(spec: SlotSpec): Promise<void> {
  for (const { home, file, newer } of signIns) {
    if (!newer) {
      continue;
    }

    const master = join(spec.masterHomes[home], file);
    const bytes = await readAgentBytes(join(spec.homes[home], file), maxSignInBytes);
    const theirs = parse(bytes);
    const ours = parse(await readAgentBytes(master, maxSignInBytes));

    // Signed out in Settings meanwhile: it stays signed out.
    if (bytes && theirs && ours && newer(theirs, ours)) {
      await writeAgentFile(master, bytes.toString("utf8"));
    }
  }
}

/** Removes what the slot's user put in the folders everyone can write to. */
async function removeTemporaryFiles(root: string): Promise<void> {
  const user = slotUserOf(root);

  if (!user) {
    return;
  }

  const left = await runAgentCommand(
    root,
    "/bin/sh",
    [
      "-c",
      `find /tmp /var/tmp /run/lock /dev/shm /dev/mqueue -mindepth 1 -user "$1" -prune -exec rm -rf -- {} + 2>/dev/null
find /tmp /var/tmp /run/lock /dev/shm /dev/mqueue -mindepth 1 -user "$1" -prune -print 2>/dev/null
true`,
      "sh",
      user,
    ],
    undefined,
    longMs,
  );

  if (left.toString().trim()) {
    throw new Error(`Temporary files of ${user} could not be removed`);
  }
}

// Links are removed rather than followed, so nothing outside the slot is touched.
const wipeScript = `set -eu
root=$1
limit=$2
[ -d "$root" ] || exit 0
# What stays is for this slot's user alone to change, and none of it runs as another.
chmod -R u+rwX,go-w -- "$root"
find "$root" ! -type l -perm /6000 -exec chmod ug-s -- {} +
find "$root" -mindepth 1 -maxdepth 1 ! -name home -exec rm -rf -- {} +
[ ! -L "$root/home" ] || rm -f -- "$root/home"
[ -d "$root/home" ] || exit 0
find "$root/home" -mindepth 1 -maxdepth 1 ! -type d -delete
for home in "$root"/home/*; do
  [ -d "$home" ] || continue
  find "$home" -mindepth 1 -maxdepth 1 ${caches.map((cache) => `! -name ${cache}`).join(" ")} -exec rm -rf -- {} +
  find "$home" -mindepth 1 -maxdepth 1 -type l -delete
done
used=$(find "$root/home" -mindepth 2 -maxdepth 2 -type d -exec du -sk -- {} + | awk '{ total += $1 } END { print total + 0 }')
if [ "$used" -gt "$limit" ]; then
  find "$root/home" -mindepth 2 -maxdepth 2 -exec rm -rf -- {} +
fi
`;

async function wipe(spec: SlotSpec): Promise<void> {
  const limit = String(spec.cacheLimitKb ?? defaultCacheLimitKb);
  await runAgentCommand(spec.root, "/bin/sh", ["-c", wipeScript, "sh", spec.root, limit], undefined, longMs);
}
