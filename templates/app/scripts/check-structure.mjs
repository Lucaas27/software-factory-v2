// Structure rules: features never import each other's files, and only
// apps/api touches the D1 binding or SQL files.
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";

const SKIP = new Set(["node_modules", "dist", ".expo", ".wrangler"]);
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
// import ... from "x", export ... from "x", import "x", require("x"), import("x")
const IMPORT =
  /\b(?:import|export)\s[^'"();]*?\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\b(?:require|import)\(\s*["']([^"']+)["']\s*\)/g;

function featureOf(path) {
  return /(?:^|\/)features\/([^/]+)\//.exec(path)?.[1] ?? null;
}

export function findStructureProblems(files) {
  const problems = [];
  for (const { path, text } of files) {
    const ownFeature = featureOf(path);
    const outsideApi = path.startsWith("apps/") && !path.startsWith("apps/api/");
    for (const match of text.matchAll(IMPORT)) {
      const spec = match[1] ?? match[2] ?? match[3];
      const line = text.slice(0, match.index + match[0].lastIndexOf(spec)).split("\n").length;
      const report = (message) => problems.push({ path, line, message });
      const target = spec.startsWith(".") ? posix.join(posix.dirname(path), spec) : spec;

      if (ownFeature && spec.startsWith(".")) {
        const other = featureOf(`${target}/`);
        if (other && other !== ownFeature) {
          report(`feature "${ownFeature}" imports feature "${other}" (${spec}); share it through packages/shared`);
        }
      }
      if (outsideApi) {
        if (spec === "cloudflare:workers") report("only apps/api may use the D1 binding (cloudflare:workers)");
        else if (target.includes("/migrations/") || target.endsWith(".sql")) {
          report(`only apps/api may use SQL or migrations (${spec})`);
        }
      }
    }
  }
  return problems;
}

function collect(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = posix.join(dir, entry.name);
    if (entry.isDirectory()) collect(full, out);
    else if (SOURCE.test(entry.name)) out.push({ path: full, text: readFileSync(full, "utf8") });
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const files = [];
  for (const root of ["apps", "packages"]) {
    try {
      collect(root, files);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const problems = findStructureProblems(files);
  for (const p of problems) console.error(`${p.path}:${p.line} ${p.message}`);
  process.exit(problems.length > 0 ? 1 : 0);
}
