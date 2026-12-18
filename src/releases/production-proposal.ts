import { type ChangeType, parseHeader } from "../delivery/conventional.ts";
import { cause } from "../server/release-watch.ts";
import type { AppRepository } from "../storage/app-releases.ts";
import type { ProductionWatchStore } from "../storage/production-watch.ts";
import { bumpFor, nextVersion, type ReleaseItem, releaseNotes } from "./plan.ts";

// Proposes a production release once a goal is done and staging has been quiet. The factory composes it from facts (the
// commits, the added migrations, staging's markers), so nothing here asks a model and nothing can be talked into it.

// The newest ok commit must have been announced this long ago, with no failure announced since.
const quietMs = 60 * 60_000;
const migrationFile = /^apps\/api\/migrations\/[A-Za-z0-9._-]+\.sql$/i;
const nameMax = 40;
const titleMax = 100;

export type ProposalDeps = {
  repositories: { appRepositories(): AppRepository[] };
  goals: { doneGoalIds(repositoryId: string): string[] };
  production: {
    lastReleased(repositoryId: string): { sha: string; version: string } | null;
    hasSha(repositoryId: string, sha: string): boolean;
    /** True while a release of the repository is running, so the last released version is not yet the newest. */
    releasing(repositoryId: string): boolean;
    recordDoneGoals(repositoryId: string, goalIds: readonly string[], now: number): void;
    triggerGoal(repositoryId: string): { goalId: string; seenAt: number } | null;
    propose(input: {
      repositoryId: string;
      goalId: string;
      sha: string;
      version: string;
      notes: string;
      databaseChange: string;
      at: string;
    }): unknown;
  };
  github: {
    root(owner: string, name: string, branch: string): Promise<string | null>;
    compare(
      owner: string,
      name: string,
      from: string,
      to: string,
    ): Promise<{
      commits: { sha: string; title: string }[];
      files: { path: string; status: string }[];
      more: boolean;
      moreFiles: boolean;
    }>;
    file(owner: string, name: string, path: string, sha: string): Promise<string>;
  };
  /** Staging errors: a kind first seen within the quiet time keeps a proposal waiting. */
  watch: Pick<ProductionWatchStore, "newStagingKindSince">;
  now?: () => number;
};

/** Text from a commit or a migration, made plain: no markup, links, mentions or control characters. */
function plain(text: string, max: number): string {
  return text
    .replace(/[\u0000-\u001f\u007f<>[\]`*~|\\{}]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function itemFor(commit: { sha: string; title: string }): ReleaseItem {
  const header = parseHeader(commit.title);
  // Anything that is not a Conventional Commit counts as a chore, which makes a patch.
  const changeType: ChangeType = header?.type ?? "chore";

  return {
    jobId: commit.sha,
    title: plain(header?.subject ?? commit.title, titleMax) || "change",
    changeType,
    pullRequestUrl: null,
    pullRequestNumber: null,
  };
}

// Splits SQL into statements with comments and string contents removed, so a ";" or a keyword inside either cannot
// mislead. Quoted names stay, because the description names them.
function statements(sql: string): string[] {
  const found: string[] = [];
  let text = "";
  let i = 0;

  const end = () => {
    if (text.trim() !== "") {
      found.push(text.trim().replace(/\s+/g, " "));
    }

    text = "";
  };

  while (i < sql.length) {
    const ch = sql[i] as string;

    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") {
        i++;
      }
    } else if (ch === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      i = close === -1 ? sql.length : close + 2;
      text += " ";
    } else if (ch === "'") {
      const close = sql.indexOf("'", i + 1);
      i = close === -1 ? sql.length : close + 1;
      text += "''";
    } else if (ch === '"' || ch === "`" || ch === "[") {
      const close = sql.indexOf(ch === "[" ? "]" : ch, i + 1);
      const stop = close === -1 ? sql.length : close + 1;
      text += sql.slice(i, stop);
      i = stop;
    } else if (ch === ";") {
      end();
      i++;
    } else {
      text += ch;
      i++;
    }
  }

  end();

  return found;
}

const nameText = '"[^"]*"|`[^`]*`|\\[[^\\]]*\\]|[A-Za-z_][\\w$]*';
const identifier = `(${nameText})`;
const schema = `(?:(?:${nameText})\\s*\\.\\s*)?`;
const unquote = (name: string | undefined) =>
  /^["`[]/.test(name ?? "") ? (name as string).slice(1, -1) : (name ?? "");
const createTable = new RegExp(`^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${schema}${identifier}`, "i");
const addColumn = new RegExp(
  `^ALTER\\s+TABLE\\s+${schema}${identifier}\\s+ADD\\s+COLUMN\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${identifier}`,
  "i",
);
const createIndex = new RegExp(
  `^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${schema}${identifier}`,
  "i",
);
// The same set the app template's check allows, so what it let through is described and nothing else.
const allowed = [
  /^CREATE\s+TABLE\b/i,
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i,
  /^ALTER\s+TABLE\s+\S+\s+ADD\s+COLUMN\b/i,
  /^INSERT\s+(?:OR\s+IGNORE\s+)?INTO\b(?!.*\bDO\s+UPDATE\b)/i,
];

function list(items: string[]): string {
  return items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** The database change of a release in plain words, from the migration files it adds. */
export function describeMigrations(files: { path: string; text: string }[]): string {
  const tables: string[] = [];
  const columns: string[] = [];
  const indexes: string[] = [];
  const refused: string[] = [];
  let rows = false;

  for (const file of files) {
    for (const statement of statements(file.text)) {
      // Names are blanked for the keyword check, so one inside a quoted name cannot pass for SQL.
      const bare = statement.replace(/"[^"]*"|`[^`]*`|\[[^\]]*\]/g, '""');

      if (!allowed.some((pattern) => pattern.test(bare))) {
        const name = plain(file.path.split("/").pop() ?? "", 60) || "a migration";

        if (!refused.includes(name)) {
          refused.push(name);
        }

        continue;
      }

      const label = (name: string | undefined) => plain(unquote(name), nameMax) || "?";
      const added = addColumn.exec(statement);

      if (added) {
        columns.push(`${label(added[2])} on ${label(added[1])}`);
      } else if (/^CREATE\s+TABLE\b/i.test(bare)) {
        tables.push(label(createTable.exec(statement)?.[1]));
      } else if (/^CREATE\b/i.test(bare)) {
        indexes.push(label(createIndex.exec(statement)?.[1]));
      } else {
        rows = true;
      }
    }
  }

  if (refused.length > 0) {
    return `Changes the database in a way a release must not: ${refused.join(", ")}.`;
  }

  const parts = [
    ...(tables.length ? [`the table${tables.length > 1 ? "s" : ""} ${list(tables)}`] : []),
    ...(columns.length ? [`the column${columns.length > 1 ? "s" : ""} ${list(columns)}`] : []),
    ...(indexes.length ? [`the index${indexes.length > 1 ? "es" : ""} ${list(indexes)}`] : []),
    ...(rows ? ["rows"] : []),
  ];

  return parts.length ? `Adds ${list(parts)}. Deletes nothing.` : "No database change.";
}

export async function proposeReleases(deps: ProposalDeps): Promise<void> {
  const now = (deps.now ?? Date.now)();

  for (const repository of deps.repositories.appRepositories()) {
    try {
      await proposeFor(deps, repository, now);
    } catch (error) {
      // One repository's trouble (GitHub) must not hold up the others; it is tried again next round.
      console.error(`[release] could not propose for ${repository.owner}/${repository.name}: ${cause(error)}`);
    }
  }
}

/** Staging has shown the candidate fine, for long enough, and has not failed since. */
function isQuiet(repository: AppRepository, now: number): boolean {
  const ok = Date.parse(repository.lastOkAt ?? "");

  if (!repository.lastOkSha || Number.isNaN(ok) || ok > now - quietMs) {
    return false;
  }

  if (repository.lastFailedAt === null) {
    return true;
  }

  const failed = Date.parse(repository.lastFailedAt);

  return !Number.isNaN(failed) && failed < ok;
}

async function proposeFor(deps: ProposalDeps, repository: AppRepository, now: number): Promise<void> {
  // Every round notes the goals that are done, so a goal's finishing time is known even before staging is quiet.
  deps.production.recordDoneGoals(repository.id, deps.goals.doneGoalIds(repository.id), now);

  // A release in flight is not "last released" yet, so a proposal now would take its version number.
  if (deps.production.releasing(repository.id)) {
    return;
  }

  // A new kind of error on staging within the quiet time is a failure of the quiet rule: nothing is said, it waits.
  if (deps.watch.newStagingKindSince(repository.id, now - quietMs)) {
    return;
  }

  const candidate = repository.lastOkSha;
  const trigger = deps.production.triggerGoal(repository.id);

  // The work of the newest finished goal has reached staging only if an ok commit was announced after it finished.
  if (!candidate || !trigger || !isQuiet(repository, now) || Date.parse(repository.lastOkAt ?? "") <= trigger.seenAt) {
    return;
  }

  const last = deps.production.lastReleased(repository.id);

  // The commit already live, or already proposed in any state, is never proposed again.
  if (last?.sha === candidate || deps.production.hasSha(repository.id, candidate)) {
    return;
  }

  const { owner, name, defaultBranch } = repository;
  const base = last?.sha ?? (await deps.github.root(owner, name, defaultBranch));

  if (!base) {
    return;
  }

  const changes = await deps.github.compare(owner, name, base, candidate);

  if (changes.commits.length === 0) {
    return;
  }

  const items = changes.commits.map(itemFor);
  const version = nextVersion(last?.version ?? null, bumpFor(items) ?? "patch");
  const notes = releaseNotes(version, new Date(now), items) + (changes.more ? "\n* and more\n" : "");
  const added = changes.files.filter((file) => migrationFile.test(file.path));
  const files = await Promise.all(
    added
      .filter((file) => file.status === "added")
      .map(async (file) => ({ path: file.path, text: await deps.github.file(owner, name, file.path, candidate) })),
  );
  // A migration that was edited, renamed or removed is not an addition, so it reads as a change a release must not make.
  const changed = added.filter((file) => file.status !== "added").map((file) => ({ path: file.path, text: "DROP;" }));
  const described = describeMigrations([...files, ...changed]);
  const databaseChange = changes.more || changes.moreFiles ? `${described} More changes were not checked.` : described;

  deps.production.propose({
    repositoryId: repository.id,
    goalId: trigger.goalId,
    sha: candidate,
    version,
    notes,
    databaseChange,
    at: new Date(now).toISOString(),
  });
}
