// Names derived from a product name: one rule shared with the factory's {{slug}} fill.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

function dashed(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function cut(value, max) {
  return value.slice(0, max).replace(/-+$/, "");
}

export function slug(name) {
  return cut(dashed(name), 40) || "app";
}

// Cloudflare limits a Worker name to 63 characters; the stage always survives.
export function workerName(name, stage) {
  const suffix = dashed(stage);
  const room = suffix ? 63 - suffix.length - 1 : 63;
  const base = cut(dashed(name), Math.max(room, 0)) || "app";
  const joined = [base, suffix].filter(Boolean).join("-");
  return cut(joined, 63);
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const [kind, name, stage] = process.argv.slice(2);
  if (kind === "slug" && name) console.log(slug(name));
  else if (kind === "worker" && name && stage) console.log(workerName(name, stage));
  else {
    console.error("usage: names.mjs slug <name> | names.mjs worker <name> <stage>");
    process.exit(2);
  }
}
