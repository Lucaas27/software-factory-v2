// A pull request that changes code must change a test, unless it is docs or style.
import { execFileSync } from "node:child_process";

const EXEMPT_TITLE = /^(?:docs|style)(?:\([^)]*\))?!?:/;
const TEST_FILE = /\.(?:test|spec)\./;
const NOT_CODE = /\.(?:md|json)$|(?:^|\/)package-lock\.json$|^design\/|^\.github\//;
const CODE_DIR = /^(?:apps\/[^/]+\/(?:src|app)|packages\/[^/]+\/src|scripts)\//;

export function testChangeProblem({ title, changed }) {
  if (EXEMPT_TITLE.test(title)) return null;
  if (changed.some((file) => TEST_FILE.test(file))) return null;
  const code = changed.filter((file) => CODE_DIR.test(file) && !NOT_CODE.test(file));
  if (code.length === 0) return null;
  return `Code changed without a test change (${code.slice(0, 3).join(", ")}${code.length > 3 ? ", ..." : ""}). Add or update a test, or start the title with docs: or style:.`;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const out = execFileSync("git", ["diff", "--name-only", "origin/main...HEAD"], { encoding: "utf8" });
  const message = testChangeProblem({
    title: process.env.PR_TITLE ?? "",
    changed: out.split("\n").filter(Boolean),
  });
  if (message) {
    console.error(message);
    process.exit(1);
  }
}
