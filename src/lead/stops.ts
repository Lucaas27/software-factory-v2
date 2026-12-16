import type { StopName } from "./decision.ts";

// Changes only the owner may allow, found by fixed rules in what a pull request changes. These hold whatever the lead
// says. They catch the plain cases; the rest is the lead's judgement.

/** `patch` is the file's part of the diff, or null when it could not be read, for example because it is too large. */
export type ChangedFile = { path: string; patch: string | null };
export type StopMatch = { stop: StopName; path: string; line: string };

const unread = "The change could not be read";
const isWorkflow = (path: string) => /^\.github\/(workflows|actions)\/.+\.ya?ml$/i.test(path);
const isDeploySetting = (path: string) =>
  /(^|\/)(wrangler[^/]*\.(toml|jsonc?)|fly\.toml|vercel\.json|Dockerfile|(docker-)?compose[^/]*\.ya?ml)$/i.test(path);
const isTest = (path: string) =>
  /(^|\/)(tests?|__tests__|integration_test|e2e|fixtures)\//i.test(path) || /[._](test|spec)\.[a-z]+$/i.test(path);
const isMigration = (path: string) => /(^|\/)migrations?\//i.test(path);
const isSql = (path: string) => /\.sql$/i.test(path);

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

  for (const { path, patch } of files) {
    const add = (stop: StopName, line: string) => found.push({ stop, path, line: line.slice(0, 300) });
    const deploys = isWorkflow(path) || isDeploySetting(path);
    const holdsData = !isTest(path);
    const sql = isSql(path) || isMigration(path);

    if (patch === null) {
      if (isWorkflow(path)) {
        add("access", unread);
      }
      if (deploys) {
        add("release", unread);
      }
      if (holdsData && sql) {
        add("data_deletion", unread);
      }
      continue;
    }

    const lines = linesOf(patch);

    for (const { sign, text } of lines) {
      if (isWorkflow(path) && sign === "+") {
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
