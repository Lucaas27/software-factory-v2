import { readFileSync, writeFileSync } from "node:fs";
import { commitMessageProblems, stripAttribution } from "./conventional.ts";

/**
 * Git `commit-msg` hook body. It removes tool attribution lines, then rejects messages that are not
 * Conventional Commits so the agent sees the problem while it can still fix it.
 */
export function checkCommitMessageFile(path: string): { ok: boolean; problems: string[] } {
  const original = readFileSync(path, "utf8");
  const cleaned = stripAttribution(original);

  if (cleaned !== original) {
    writeFileSync(path, cleaned);
  }

  const problems = commitMessageProblems(cleaned);

  return { ok: problems.length === 0, problems };
}

if (process.argv[1]?.endsWith("commit-msg-hook.ts") && process.argv[2]) {
  const result = checkCommitMessageFile(process.argv[2]);

  if (!result.ok) {
    console.error("Commit rejected. Use Conventional Commits, for example \"fix: handle empty input\".");

    for (const problem of result.problems) {
      console.error(`- ${problem}`);
    }

    process.exitCode = 1;
  }
}
