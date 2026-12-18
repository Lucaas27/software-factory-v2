// A pull request that changes code must change a test, unless it is docs or style.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const EXEMPT_TITLE = /^(?:docs|style)(?:\([^)]*\))?!?:/;
const TEST_FILE = /\.(?:test|spec)\./;
const NOT_CODE = /\.(?:md|json)$|\.d\.ts$|(?:^|\/)generated\/|(?:^|\/)package-lock\.json$|^design\/|^\.github\//;
const CODE_DIR = /^(?:apps\/[^/]+\/(?:src|app)|packages\/[^/]+\/src|scripts)\//;

export function testChangeProblem({ title, changed }) {
  if (EXEMPT_TITLE.test(title)) return null;
  if (changed.some((file) => TEST_FILE.test(file))) return null;
  const code = changed.filter((file) => CODE_DIR.test(file) && !NOT_CODE.test(file));
  if (code.length === 0) return null;
  return `Code changed without a test change (${code.slice(0, 3).join(", ")}${code.length > 3 ? ", ..." : ""}). Add or update a test, or start the title with docs: or style:.`;
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const title = process.env.PR_TITLE;
  if (title === undefined) {
    console.error("PR_TITLE is not set; the workflow must pass the pull request title.");
    process.exit(1);
  }
  let out;
  try {
    // Deleted files are left out so removing a test does not count as changing one.
    out = execFileSync("git", ["diff", "--name-only", "--diff-filter=ACMR", "origin/main...HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    console.error(
      `git diff against origin/main failed (${String(error.stderr ?? error.message).trim()}). In CI check out with fetch-depth: 0.`,
    );
    process.exit(1);
  }
  const message = testChangeProblem({ title, changed: out.split("\n").filter(Boolean) });
  if (message) {
    console.error(message);
    process.exit(1);
  }
}
