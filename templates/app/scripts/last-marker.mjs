// Finds the newest release marker among commit comments. Only comments written by the
// Actions bot count, because anyone can comment on a public repository.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseProductionMarker } from "./production-marker.mjs";
import { parseReleaseMarker } from "./release-marker.mjs";

const BOT = "github-actions[bot]";

// comments: [{ id, commit_id, login, body }]; options: { exclude, only, needFingerprint }.
export function lastMarker(comments, { exclude, only, needFingerprint } = {}) {
  const ordered = [...comments].sort((a, b) => a.id - b.id);
  let found = null;
  for (const comment of ordered) {
    if (comment.login !== BOT) continue;
    if (exclude && comment.commit_id === exclude) continue;
    if (only && comment.commit_id !== only) continue;
    const marker = parseReleaseMarker(comment.body ?? "");
    if (!marker) continue;
    if (needFingerprint && !(marker.ok && marker.fingerprint)) continue;
    found = marker;
  }
  return found;
}

// The last successful production release that carries a fingerprint: what the phone app was last built from.
export function lastProductionMarker(comments) {
  const ordered = [...comments].sort((a, b) => a.id - b.id);
  let found = null;
  for (const comment of ordered) {
    if (comment.login !== BOT) continue;
    const marker = parseProductionMarker(comment.body ?? "");
    if (marker?.step === "release" && marker.ok && marker.fingerprint) found = marker;
  }
  return found;
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const option = (name) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  // Input is one JSON comment per line, as `gh api --jq` prints them.
  const comments = readFileSync(0, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  const found = args.includes("--production")
    ? lastProductionMarker(comments)
    : lastMarker(comments, {
        exclude: option("--exclude"),
        only: option("--only"),
        needFingerprint: args.includes("--need-fingerprint"),
      });
  if (found) console.log(JSON.stringify(found));
}
