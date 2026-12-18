// Structure rules: features never import each other's files, and only
// apps/api touches the D1 binding or SQL files.
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import { pathToFileURL } from "node:url";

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
      const resolved = target.split("?")[0];

      if (ownFeature) {
        // Relative paths are resolved; aliases and package paths are read as written.
        const other = featureOf(`${target}/`);
        if (other && other !== ownFeature) {
          report(`feature "${ownFeature}" imports feature "${other}" (${spec}); share it through packages/shared`);
        }
      }
      if (outsideApi) {
        if (spec === "cloudflare:workers") report("only apps/api may use the D1 binding (cloudflare:workers)");
        else if (/(?:^|\/)migrations(?:\/|$)/.test(resolved) || resolved.endsWith(".sql")) {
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

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const files = [];
  for (const root of ["apps", "packages"]) {
    try {
      collect(root, files);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (files.length === 0) {
    console.error("check-structure: no source files found under apps/ or packages/; run it from the repository root");
    process.exit(1);
  }
  const problems = findStructureProblems(files);
  for (const p of problems) console.error(`${p.path}:${p.line} ${p.message}`);
  process.exit(problems.length > 0 ? 1 : 0);
}
