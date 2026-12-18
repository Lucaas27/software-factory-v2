import type { StopName } from "./decision.ts";

// Changes only the owner may allow, found by fixed rules in what a pull request changes. These hold whatever the lead
// says. They catch the plain cases; the rest is the lead's judgement.

/** `patch` is the file's part of the diff, or null when it could not be read, for example because it is too large. */
export type ChangedFile = { path: string; patch: string | null; previousPath?: string; sha?: string };
export type StopMatch = { stop: StopName; path: string; line: string };

const unread = "The change could not be read";

/** Named with the commit, so an Allow for it does not cover whatever is pushed later. */
export function tooManyFiles(headSha: string): StopMatch {
  return { stop: "data_deletion", path: "More than 300 files", line: `Too many changed files to check (${headSha})` };
}
const isWorkflow = (path: string) => /^\.github\/(workflows|actions)\/.+\.ya?ml$/i.test(path);
const isDeploySetting = (path: string) =>
  /(^|\/)(wrangler[^/]*\.(toml|jsonc?)|fly\.toml|vercel\.json|Dockerfile|(docker-)?compose[^/]*\.ya?ml)$/i.test(path);
// A setting in here waits for the next deploy, and whether a merge starts one is for the workflows to say.
const isWorkerSetting = (path: string) => /(^|\/)wrangler[^/]*\.(toml|jsonc?)$/i.test(path);
// The files that decide what reaches production and when. Only the owner's tap may start that, so an agent's change to
// any of them waits for the owner, whatever its lines say.
const isProductionFile = (path: string) =>
  /(^|\/)\.github\/workflows\/(setup-production|release|restore-database)\.ya?ml$/i.test(path) ||
  /(^|\/)apps\/[^/]+\/wrangler\.production\.jsonc$/i.test(path);
const isTest = (path: string) =>
  /(^|\/)(tests?|__tests__|integration_test|e2e|fixtures)\//i.test(path) || /[._](test|spec)\.[a-z]+$/i.test(path);
const isMigration = (path: string) => /(^|\/)migrations?\//i.test(path);
const isSql = (path: string) => /\.sql$/i.test(path);

const everySecret = /\bsecrets\s*:\s*inherit\b|\btoJSON\s*\(\s*secrets\s*\)/i;
const secretName = /\bsecrets(?:\.|\[\s*['"])([A-Za-z_][A-Za-z0-9_]*)/g;
/** The secrets a workflow file uses, by name. */
export function secretsNamed(text: string): string[] {
  return [...text.matchAll(secretName)].map(([, name]) => name);
}

const destroys = /\bDROP\s+(TABLE|COLUMN|SCHEMA|DATABASE)\b|\bTRUNCATE\s+TABLE\b/i;
// Without TABLE it is also an ordinary English word, so it counts only where the file is SQL.
const shortTruncate = /\bTRUNCATE\s+(ONLY\s+)?["'`\w]/i;
const deletes = /\bDELETE\s+FROM\b/gi;

type Line = { sign: string; text: string };

function linesOf(patch: string): Line[] {
  return patch
    .split("\n")
    .filter((line) => /^[-+ ]/.test(line))
    .map((line) => ({ sign: line[0], text: line.slice(1).trim() }));
}

/** Added lines that start a DELETE. Without a WHERE before its end it takes every row. */
function deletions(lines: readonly Line[], everyOne: boolean): string[] {
  const after = lines.filter((line) => line.sign !== "-");

  return after.flatMap((line, index) => {
    if (line.sign !== "+") {
      return [];
    }

    const unsafe = [...line.text.matchAll(deletes)].some((match) => {
      const rest = [line.text.slice(match.index), ...after.slice(index + 1).map((next) => next.text)].join("\n");

      return everyOne || !/\bWHERE\b/i.test(rest.split(";")[0]);
    });

    return unsafe ? [line.text] : [];
  });
}

/** `knownSecrets` are the names the default branch's workflows already use. */
export function stopMatches(files: readonly ChangedFile[], knownSecrets: ReadonlySet<string>): StopMatch[] {
  const found: StopMatch[] = [];

  for (const { path, patch, previousPath, sha } of files) {
    const add = (stop: StopName, line: string) => found.push({ stop, path, line: line.slice(0, 300) });
    const deploys = isWorkflow(path) || (isDeploySetting(path) && !isWorkerSetting(path));
    const holdsData = !isTest(path);
    const sql = isSql(path) || isMigration(path);

    // A move shows none of the file's lines, so into or out of a watched place it is as good as unread.
    const moved = previousPath !== undefined && previousPath !== path ? previousPath : null;
    const either = (is: (name: string) => boolean) => is(path) || (moved !== null && is(moved));
    const unseen = (is: (name: string) => boolean) =>
      patch === null ? either(is) : moved !== null && is(path) !== is(moved);
    const line = sha ? `${unread} (version ${sha})` : unread;

    if (either(isProductionFile)) {
      add(
        "release",
        sha ? `A production workflow or setting changed (version ${sha})` : "A production workflow or setting changed",
      );
    }
    if (unseen(isWorkflow)) {
      add("access", line);
    }
    if (unseen((name) => isWorkflow(name) || isDeploySetting(name))) {
      add("release", line);
    }
    if (unseen((name) => !isTest(name) && isSql(name)) || unseen((name) => !isTest(name) && isMigration(name))) {
      add("data_deletion", line);
    }

    if (patch === null) {
      continue;
    }

    const lines = linesOf(patch);

    for (const { sign, text } of lines) {
      if (isWorkflow(path) && sign === "+") {
        if (everySecret.test(text)) {
          add("access", text);
        }
        for (const name of secretsNamed(text)) {
          if (!knownSecrets.has(name)) {
            add("access", text);
          }
        }
      }
      if (deploys && sign !== " " && /production/i.test(text)) {
        add("release", text);
      }
      if (holdsData && sign === "+" && (destroys.test(text) || (sql && shortTruncate.test(text)))) {
        add("data_deletion", text);
      }
    }

    if (holdsData) {
      for (const line of deletions(lines, isMigration(path))) {
        add("data_deletion", line);
      }
    }
  }

  return found;
}

const same = (a: StopMatch, b: StopMatch) => a.stop === b.stop && a.path === b.path && a.line === b.line;

/** The matches the owner has not allowed yet. */
export function unallowed(matches: readonly StopMatch[], allowed: readonly StopMatch[]): StopMatch[] {
  return matches.filter((match) => !allowed.some((other) => same(match, other)));
}
